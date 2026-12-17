import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeoutProblems, recordCloseoutReview, registerCloseout, stopIncomplete } from "./closeout-gate.js";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import yaml from "js-yaml";
import {
  buildCoordinatorForkContext,
  buildWorkerForkContext,
  buildWorkspaceRulesContext,
} from "./context-builder.js";
import {
  loadDshCatalog,
  resolveModelSelection,
} from "./dsh-catalog.js";
import {
  deterministicWorkerUuid,
  emitNativeWorkerActivity,
  emitNativeWorkerError,
  emitNativeWorkerStart,
  emitNativeWorkerWaiting,
  syncNativeSwarmView,
} from "./native-ui-sync.js";
import {
  createNewSwarmState,
  listSwarmSummaries,
  loadActiveSwarmId,
  loadModelPolicy,
  loadSwarmState,
  ROLE_PRESET_KEYS,
  saveModelPolicy,
  saveSwarmState,
  setActiveSwarmId,
} from "./state.js";
import type {
  BoardMessage,
  DshCatalog,
  ModelPolicy,
  ModelPolicyMode,
  RolePresetKey,
  SwarmPlan,
  SwarmState,
  SwarmSummary,
  TraceEntry,
  WorkerImageOverride,
  WorkerState,
  WorkspaceFileChange,
  WorkspaceMode,
} from "./types.js";
import {
  DAEMON_INFO_PATH,
  PATCHES_ROOT,
  resolveDistFile,
} from "./paths.js";
import {
  cleanupWorkerWorkspace,
  getWorkspaceChanges,
  mergeWorkerWorkspace,
  prepareWorkspace,
} from "./worktree.js";

export { DAEMON_INFO_PATH };

const WORKER_NAME_REGEX = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const MENTION_REGEX = /(?<![a-zA-Z0-9._-])[@＠]([a-z0-9][a-z0-9_-]{0,23})/gi;

function isBlockingWaitTool(tool: string): boolean {
  const normalized = tool.trim().toLowerCase();
  return (
    normalized === "wait_agent" ||
    normalized.endsWith("__wait_agent") ||
    normalized.endsWith("/wait_agent")
  );
}

function resolveWorkerBridgePath(): string {
  return resolveDistFile("worker-board-mcp.mjs").replace(/\\/g, "/");
}

function generateSwarmId(): string {
  return `swarm-${new Date().toISOString().slice(11, 19).replace(/:/g, "")}-${randomUUID().slice(0, 6)}`;
}

function clampTrace(trace: TraceEntry[]): void {
  if (trace.length > 50) {
    trace.splice(0, trace.length - 50);
  }
}

function clipInlineText(raw: string, maxLen: number): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1).trimEnd()}…` : clean;
}

function pickStringField(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
): string {
  if (!obj) return "";
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) {
      return v.trim();
    }
  }
  return "";
}

/**
 * 纯本地提炼工具调用参数为可读中文动作摘要，零额外 Token 消耗。
 */
function formatToolActivitySummary(tool: string, input: unknown): string {
  const obj =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : undefined;

  const rawPath = pickStringField(obj, [
    "file_path",
    "filePath",
    "path",
    "target_file",
    "Path",
    "AbsolutePath",
    "TargetFile",
  ]);
  const fileLabel = rawPath ? basename(rawPath.replace(/[\\/]+$/, "")) || rawPath : "";
  const cmdText = clipInlineText(
    pickStringField(obj, ["command", "cmd", "CommandLine", "script"]),
    56,
  );
  const queryText = clipInlineText(
    pickStringField(obj, ["pattern", "query", "regex", "glob"]),
    40,
  );

  const normalized = tool.toLowerCase();
  let summary = "";

  if (normalized === "edit" || normalized === "edit_file" || normalized === "replace") {
    summary = fileLabel ? `编辑 ${fileLabel}` : "编辑文件";
  } else if (normalized === "write" || normalized === "write_file") {
    summary = fileLabel ? `写入 ${fileLabel}` : "写入文件";
  } else if (normalized === "read" || normalized === "read_file") {
    summary = fileLabel ? `读取 ${fileLabel}` : "读取文件";
  } else if (normalized === "read_image" || normalized === "view_image") {
    summary = fileLabel ? `看图 ${fileLabel}` : "查看图片";
  } else if (
    normalized === "pwsh" ||
    normalized === "powershell" ||
    normalized === "bash" ||
    normalized === "sh" ||
    normalized === "shell" ||
    normalized === "run_command"
  ) {
    summary = cmdText ? `执行 ${cmdText}` : "执行命令";
  } else if (
    normalized === "grep" ||
    normalized === "ripgrep" ||
    normalized === "search" ||
    normalized === "glob" ||
    normalized === "find"
  ) {
    const target = queryText || fileLabel;
    summary = target ? `搜索 ${target}` : "检索代码";
  } else if (normalized === "mcp__swarm__board_post") {
    const postSnippet = clipInlineText(
      pickStringField(obj, ["content", "text"]),
      44,
    );
    summary = postSnippet ? `看板发帖: ${postSnippet}` : "看板发帖";
  } else if (normalized === "mcp__swarm__board_read") {
    summary = "读取看板消息";
  } else if (normalized === "mcp__swarm__team_status") {
    summary = "查看团队状态";
  } else if (normalized === "mcp__swarm__spawn_helper") {
    const helperName = pickStringField(obj, ["name"]);
    summary = helperName ? `招募助手 ${helperName}` : "招募助手";
  } else {
    const detail = fileLabel || cmdText || queryText;
    summary = detail ? `${tool}: ${detail}` : tool;
  }

  return clipInlineText(summary, 80) || tool;
}

/**
 * 纯本地提取推理思考首句或标题，供官方与自研看板展示实时思维进度。
 */
function extractThinkingSnippet(text: string, model: string): string {
  const headingMatch = /\*\*([^*\n]{3,60})\*\*/.exec(text);
  if (headingMatch?.[1]) {
    const heading = clipInlineText(headingMatch[1], 56);
    if (heading) return heading;
  }

  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = rawLine
      .replace(/^\s*(?:[#>*+-]+|\d+[.)、])\s*/, "")
      .replace(/[`*]/g, "");
    const candidate = clipInlineText(cleaned, 56);
    if (candidate.length >= 4) {
      return candidate;
    }
  }

  return `正在用 ${model} 推理`;
}

/**
 * 跨平台强制终止子进程及其派生出的整棵孙进程树，防止 Windows 下残余僵尸进程占用文件锁与 CPU。
 */
export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid || child.killed || child.exitCode !== null) {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    return;
  }

  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 5000,
      });
    } catch {
      // ignore
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    return;
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

export class SwarmOrchestrator {
  private httpServer: Server | null = null;
  private internalApiUrl = "";
  private activeSwarm: SwarmState;
  private swarmsCache = new Map<string, SwarmState>();
  private reviewRunTokens = new Map<string, string>();
  private runningChildren = new Map<string, ChildProcess>(); // key: `${swarmId}:${workerName}`
  private workerLastEventAt = new Map<string, number>();
  private workerStallAlertCount = new Map<string, number>();
  private workerLastStallAlertAt = new Map<string, number>();
  private workerBlockingWaitTool = new Map<string, string>();
  private wakePreemptedKeys = new Set<string>();
  private swarmLogicalStallAlertedSeq = new Map<string, number>();
  private swarmLastErrorAlertAt = new Map<string, number>();
  private watchdogTimer: NodeJS.Timeout | null = null;
  private idleWaiters = new Set<() => void>();
  private defaultWorkspaceRoot: string;
  private ownsDaemonFile = false;
  private modelPolicy: ModelPolicy;

  constructor(defaultWorkspaceRoot?: string) {
    this.defaultWorkspaceRoot = resolve(defaultWorkspaceRoot ?? process.cwd());
    this.modelPolicy = loadModelPolicy();
    const lastId = loadActiveSwarmId();
    const loaded = lastId ? loadSwarmState(lastId) : null;
    if (loaded) {
      this.activeSwarm = loaded;
      this.swarmsCache.set(loaded.id, loaded);
      this.reconcileStoppedNativeWorkers(loaded);
    } else {
      this.activeSwarm = createNewSwarmState({
        id: generateSwarmId(),
        workspaceRoot: this.defaultWorkspaceRoot,
      });
      this.swarmsCache.set(this.activeSwarm.id, this.activeSwarm);
      saveSwarmState(this.activeSwarm);
      setActiveSwarmId(this.activeSwarm.id);
    }
  }

  async ensureStarted(options?: { writeDaemonFile?: boolean }): Promise<string> {
    if (this.httpServer && this.internalApiUrl) {
      if (options?.writeDaemonFile && !this.ownsDaemonFile) {
        this.writeDaemonInfo();
      }
      return this.internalApiUrl;
    }

    const server = createServer((req, res) => {
      this.handleHttpRequest(req, res).catch((err) => {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      });
    });

    // 彻底关闭服务端默认 300s requestTimeout，避免长 wait (>5分钟) 触发 read ECONNRESET
    server.requestTimeout = 0;
    server.headersTimeout = 0;
    server.keepAliveTimeout = 0;

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });

    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("内部看板 HTTP 服务监听失败");
    }
    this.httpServer = server;
    this.internalApiUrl = `http://127.0.0.1:${address.port}`;
    this.startWatchdog();
    if (options?.writeDaemonFile) {
      this.writeDaemonInfo();
    }
    return this.internalApiUrl;
  }

  private startWatchdog(): void {
    if (this.watchdogTimer) return;
    const stallSec = Math.max(1, Number(process.env.DSH_SWARM_STALL_TIMEOUT_SEC || 900));
    const stallMs = stallSec * 1000;
    const intervalMs = Math.max(
      250,
      Number(process.env.DSH_SWARM_WATCHDOG_INTERVAL_SEC || 30) * 1000,
    );
    const defaultLogicalSec = process.env.DSH_SWARM_STALL_TIMEOUT_SEC
      ? Math.max(1, Math.floor(stallSec))
      : 180;
    const logicalStallMs =
      Math.max(1, Number(process.env.DSH_SWARM_LOGICAL_STALL_SEC || defaultLogicalSec)) * 1000;

    const donePrefixRe = /^(@[A-Za-z0-9_-]+[\s,:–—-]*)*(?:\*\*|\*|`|_)?\[done\]/i;

    this.watchdogTimer = setInterval(() => {
      const now = Date.now();

      // 1. 进程静默检测：某个 running worker 长期无 stdout 事件，最多周期提醒 3 次
      for (const [key, child] of this.runningChildren.entries()) {
        if (child.killed || child.exitCode !== null) continue;
        const sep = key.indexOf(":");
        if (sep <= 0) continue;
        const swarmId = key.slice(0, sep);
        const workerName = key.slice(sep + 1);
        const swarm =
          this.swarmsCache.get(swarmId) ??
          (this.activeSwarm.id === swarmId ? this.activeSwarm : undefined);
        const worker = swarm?.workers[workerName];
        if (!swarm || !worker || worker.status !== "working") continue;

        const lastAt = this.workerLastEventAt.get(key) ?? worker.updatedAt ?? now;
        const alertCount = this.workerStallAlertCount.get(key) ?? 0;
        const lastAlertAt = this.workerLastStallAlertAt.get(key) ?? lastAt;
        if (alertCount < 3 && now - lastAt >= stallMs && now - lastAlertAt >= stallMs) {
          const nextCount = alertCount + 1;
          this.workerStallAlertCount.set(key, nextCount);
          this.workerLastStallAlertAt.set(key, now);
          const idleSec = Math.round((now - lastAt) / 1000);
          worker.currentActivity = `疑似静默卡顿（已 ${idleSec}s 无输出，第 ${nextCount}/3 次提醒）`;
          this.pushTrace(worker, "system", `看门狗告警 (${nextCount}/3)：已静默 ${idleSec}s 无输出`);
          this.appendMessage(swarm, {
            author: "system",
            authorKind: "system",
            content: `⚠️ [Watchdog] @coordinator 成员 @${worker.name} 已连续 ${idleSec}s 未产生任何新事件（第 ${nextCount}/3 次提醒），当前活动: ${worker.currentActivity}；建议检查或中断重试。`,
            autoWake: false,
          });
          saveSwarmState(swarm);
        }
      }

      // 2. 逻辑卡死检测（对标官方 swarm_monitor）：全员空闲但尚未结案，通知 @coordinator 介入
      for (const swarm of this.swarmsCache.values()) {
        if (swarm.closeoutStop) continue;
        const activeWorkers = Object.values(swarm.workers).filter((w) => w.status !== "killed");
        if (activeWorkers.length === 0) continue;
        if (activeWorkers.some((w) => w.status === "working" || Boolean(w.pendingWakePrompt))) {
          continue;
        }
        if (swarm.messages.length === 0) continue;

        let lastNonWatchdog: BoardMessage | undefined;
        let lastCoordMsg: BoardMessage | undefined;
        for (let i = swarm.messages.length - 1; i >= 0; i -= 1) {
          const m = swarm.messages[i];
          if (!lastCoordMsg && m.authorKind === "coordinator") {
            lastCoordMsg = m;
          }
          if (
            !lastNonWatchdog &&
            !(m.author === "system" && m.content.includes("[Watchdog]"))
          ) {
            lastNonWatchdog = m;
          }
          if (lastNonWatchdog && lastCoordMsg) break;
        }

        if (!lastNonWatchdog) continue;
        // 已有总控 [done] 结案且之后无新非看门狗消息 → 自动静默，不再打扰
        if (
          lastCoordMsg &&
          donePrefixRe.test(lastCoordMsg.content.trim()) &&
          lastNonWatchdog.seq <= lastCoordMsg.seq
        ) {
          continue;
        }

        if (now - lastNonWatchdog.ts < logicalStallMs) continue;
        if (this.swarmLogicalStallAlertedSeq.get(swarm.id) === lastNonWatchdog.seq) {
          continue;
        }

        const unfinishedNames = activeWorkers
          .filter((w) => {
            if (w.status === "error") return true;
            let lastWorkerMsg: BoardMessage | undefined;
            for (let i = swarm.messages.length - 1; i >= 0; i -= 1) {
              if (swarm.messages[i].author === w.name) {
                lastWorkerMsg = swarm.messages[i];
                break;
              }
            }
            return !lastWorkerMsg || !donePrefixRe.test(lastWorkerMsg.content.trim());
          })
          .map((w) => `@${w.name}(${w.status})`);

        const idleSec = Math.round((now - lastNonWatchdog.ts) / 1000);
        this.swarmLogicalStallAlertedSeq.set(swarm.id, lastNonWatchdog.seq);
        this.appendMessage(swarm, {
          author: "system",
          authorKind: "system",
          content: `⚠️ [Watchdog] @coordinator 蜂群当前全员空闲但尚未结案（最后有效消息 #${lastNonWatchdog.seq} 来自 @${lastNonWatchdog.author}，已静默 ${idleSec}s${unfinishedNames.length > 0 ? `；未完结成员: ${unfinishedNames.join(", ")}` : ""}），请检查是否漏写 @ 交接、需要切换模型或执行 finish。`,
          autoWake: false,
        });
        saveSwarmState(swarm);
      }
    }, intervalMs);
    this.watchdogTimer.unref?.();
  }

  private writeDaemonInfo(): void {
    mkdirSync(dirname(DAEMON_INFO_PATH), { recursive: true });
    writeFileSync(
      DAEMON_INFO_PATH,
      JSON.stringify(
        {
          pid: process.pid,
          apiUrl: this.internalApiUrl,
          updatedAt: Date.now(),
        },
        null,
        2,
      ),
      "utf8",
    );
    this.ownsDaemonFile = true;
  }

  async close(): Promise<void> {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.ownsDaemonFile) {
      try {
        if (existsSync(DAEMON_INFO_PATH)) {
          const info = JSON.parse(readFileSync(DAEMON_INFO_PATH, "utf8")) as { pid?: number };
          if (info.pid === process.pid) {
            rmSync(DAEMON_INFO_PATH, { force: true });
          }
        }
      } catch {
        // ignore
      }
      this.ownsDaemonFile = false;
    }
    for (const [, child] of this.runningChildren) {
      killProcessTree(child);
    }
    this.runningChildren.clear();
    this.workerBlockingWaitTool.clear();
    this.wakePreemptedKeys.clear();
    if (this.httpServer) {
      await new Promise<void>((resolveClose) => {
        this.httpServer?.close(() => resolveClose());
      });
      this.httpServer = null;
      this.internalApiUrl = "";
    }
  }

  getActiveSwarm(): SwarmState {
    return this.activeSwarm;
  }

  listSwarms(): SwarmSummary[] {
    return listSwarmSummaries();
  }

  async getCatalog(forceRefresh = false): Promise<DshCatalog> {
    return loadDshCatalog(forceRefresh);
  }

  switchOrCreateSwarm(options: {
    swarmId?: string;
    title?: string;
    workspaceRoot?: string;
    conversationId?: string;
    plan?: SwarmPlan;
    createNew?: boolean;
    maxAutoWakes?: number;
  }): SwarmState {
    if (options.swarmId && !options.createNew) {
      const existing = this.getSwarmById(options.swarmId);
      if (!existing) {
        throw new Error(`未找到蜂群 "${options.swarmId}"`);
      }
      if (options.conversationId) {
        existing.conversationId = options.conversationId.trim();
        existing.lastSyncedBoardSeq = 0;
        saveSwarmState(existing);
      }
      syncNativeSwarmView(existing, undefined, Boolean(options.conversationId));
      this.activeSwarm = existing;
      setActiveSwarmId(existing.id);
      return existing;
    }

    const created = createNewSwarmState({
      id: generateSwarmId(),
      title: options.title,
      workspaceRoot: options.workspaceRoot ?? this.activeSwarm.workspaceRoot,
      maxAutoWakes: options.maxAutoWakes ?? this.activeSwarm.maxAutoWakes,
    });
    if (options.conversationId?.trim()) {
      created.conversationId = options.conversationId.trim();
    }
    if (options.plan) {
      created.plan = options.plan;
    }
    this.swarmsCache.set(created.id, created);
    this.activeSwarm = created;
    setActiveSwarmId(created.id);
    syncNativeSwarmView(created, undefined, true);
    saveSwarmState(created);
    return created;
  }

  private findSwarmByConversationId(conversationId: string): SwarmState | null {
    const trimmed = conversationId.trim();
    if (!trimmed) return null;

    let bestCached: SwarmState | null = null;
    for (const s of this.swarmsCache.values()) {
      if (s.conversationId === trimmed) {
        if (!bestCached || s.updatedAt > bestCached.updatedAt) {
          bestCached = s;
        }
      }
    }
    if (bestCached) return bestCached;

    for (const summary of listSwarmSummaries()) {
      if (summary.conversationId === trimmed) {
        const loaded = this.getSwarmById(summary.id);
        if (loaded) return loaded;
      }
    }
    return null;
  }

  private resolveTargetSwarm(options?: {
    swarmId?: string;
    conversationId?: string;
  }): SwarmState {
    const reqSwarmId = options?.swarmId?.trim();
    if (reqSwarmId) {
      const target = this.getSwarmById(reqSwarmId);
      if (!target) {
        throw new Error(`未找到蜂群 "${reqSwarmId}"`);
      }
      return target;
    }

    const reqConvId = options?.conversationId?.trim();
    if (reqConvId) {
      const matched = this.findSwarmByConversationId(reqConvId);
      if (matched) {
        return matched;
      }
    }

    return this.activeSwarm;
  }

  setTitle(title: string, swarmId?: string): SwarmState {
    const swarm = swarmId ? this.getSwarmById(swarmId) : this.activeSwarm;
    if (!swarm) throw new Error(`未找到蜂群 "${swarmId}"`);
    swarm.title = title.trim() || swarm.title;
    syncNativeSwarmView(swarm);
    saveSwarmState(swarm);
    return swarm;
  }

  setWorkspaceRoot(workspaceRoot: string, swarmId?: string): SwarmState {
    const swarm = swarmId ? this.getSwarmById(swarmId) : this.activeSwarm;
    if (!swarm) throw new Error(`未找到蜂群 "${swarmId}"`);
    swarm.workspaceRoot = resolve(workspaceRoot);
    syncNativeSwarmView(swarm);
    saveSwarmState(swarm);
    return swarm;
  }

  setConversationId(conversationId: string, swarmId?: string): SwarmState {
    const swarm = swarmId ? this.getSwarmById(swarmId) : this.activeSwarm;
    if (!swarm) throw new Error(`未找到蜂群 "${swarmId}"`);
    const trimmed = conversationId.trim();
    if (!trimmed) return swarm;
    const changed = swarm.conversationId !== trimmed;
    swarm.conversationId = trimmed;
    if (changed) {
      swarm.lastSyncedBoardSeq = 0;
    }
    syncNativeSwarmView(swarm, undefined, changed);
    saveSwarmState(swarm);
    return swarm;
  }

  setPlan(plan: SwarmPlan, swarmId?: string): SwarmState {
    const swarm = swarmId ? this.getSwarmById(swarmId) : this.activeSwarm;
    if (!swarm) throw new Error(`未找到蜂群 "${swarmId}"`);
    swarm.plan = plan;
    syncNativeSwarmView(swarm);
    saveSwarmState(swarm);
    return swarm;
  }

  setMaxAutoWakes(maxAutoWakes: number, swarmId?: string): SwarmState {
    const swarm = swarmId ? this.getSwarmById(swarmId) : this.activeSwarm;
    if (!swarm) throw new Error(`未找到蜂群 "${swarmId}"`);
    swarm.maxAutoWakes = Math.max(0, Math.min(100, Math.floor(maxAutoWakes)));
    saveSwarmState(swarm);
    return swarm;
  }

  private getSwarmById(swarmId: string): SwarmState | null {
    const cached = this.swarmsCache.get(swarmId);
    if (cached) return cached;
    const loaded = loadSwarmState(swarmId);
    if (loaded) {
      this.swarmsCache.set(swarmId, loaded);
      this.reconcileStoppedNativeWorkers(loaded);
      return loaded;
    }
    return null;
  }

  /**
   * 守护进程重启后将恢复为 stopped 但官方面板仍停留在 Working 的成员拉齐为等待/停止态。
   */
  private reconcileStoppedNativeWorkers(swarm: SwarmState): void {
    const recovered = Object.values(swarm.workers).filter(
      (w) => w.status === "stopped" && w.currentActivity.includes("上次会话已中断"),
    );
    if (recovered.length === 0) return;

    for (const worker of recovered) {
      worker.currentActivity = "守护进程重启，等待再次唤醒";
      emitNativeWorkerWaiting(swarm, worker);
    }
    syncNativeSwarmView(swarm);
    saveSwarmState(swarm);
  }

  private matchRolePreset(name: string, role?: string): RolePresetKey {
    const text = `${name} ${role ?? ""}`.toLowerCase();
    if (/architect|plan|design|架构|规划|设计/.test(text)) return "architect";
    if (/review|audit|critic|check|审查|评审|审核/.test(text)) return "reviewer";
    if (/test|qa|verify|spec|测试|验收|单测/.test(text)) return "tester";
    if (/research|explor|doc|write|read|调研|研究|文档|分析/.test(text)) return "researcher";
    if (/code|dev|impl|fix|build|front|back|feat|开发|编码|实现|修复/.test(text)) return "coder";
    return "default";
  }

  getModelPolicy(): ModelPolicy {
    // 返回深拷贝并同步磁盘最新态，避免多处写入产生脏缓存
    this.modelPolicy = loadModelPolicy();
    return {
      mode: this.modelPolicy.mode,
      roles: { ...this.modelPolicy.roles },
      updatedAt: this.modelPolicy.updatedAt,
    };
  }

  updateModelPolicy(patch: {
    mode?: ModelPolicyMode;
    roles?: Partial<Record<string, string>>;
  }): ModelPolicy {
    const next = this.getModelPolicy();
    if (patch.mode === "auto" || patch.mode === "custom") {
      next.mode = patch.mode;
    }
    if (patch.roles && typeof patch.roles === "object") {
      for (const key of ROLE_PRESET_KEYS) {
        const val = patch.roles[key];
        if (typeof val === "string") {
          const trimmed = val.trim();
          next.roles[key] = !trimmed || trimmed.toLowerCase() === "auto" ? "auto" : trimmed;
        }
      }
    }
    saveModelPolicy(next);
    this.modelPolicy = next;
    return this.getModelPolicy();
  }

  formatModelPolicySummary(policy: ModelPolicy): string {
    if (policy.mode === "auto") {
      return "自动（由 Agent 根据任务自行选择最适合的模型）";
    }
    const labels: Record<RolePresetKey, string> = {
      architect: "架构",
      coder: "开发",
      reviewer: "审查",
      tester: "测试",
      researcher: "调研",
      default: "其他",
    };
    const parts = ROLE_PRESET_KEYS.map(
      (k) => `${labels[k]}=${policy.roles[k] === "auto" ? "自动" : policy.roles[k]}`,
    );
    return `自定义 (${parts.join(" · ")})`;
  }

  private resolveEffectiveModelArg(options: {
    name: string;
    role?: string;
    model?: string;
    author?: string;
    overridePolicy?: boolean;
  }): string | undefined {
    const rawModel = options.model?.trim();
    const explicitModel =
      !rawModel || rawModel.toLowerCase() === "auto" ? undefined : rawModel;

    if (options.overridePolicy) {
      return explicitModel;
    }

    const policy = this.getModelPolicy();
    if (policy.mode !== "custom") {
      return explicitModel;
    }

    const slot = this.matchRolePreset(options.name, options.role);
    const slotModel = policy.roles[slot]?.trim();
    if (!slotModel || slotModel.toLowerCase() === "auto") {
      return explicitModel;
    }

    // 人类在表单中若手动选了具体模型则优先采用；Agent 派单则强制遵循用户自定义的岗位模型策略
    if (options.author === "human" && explicitModel) {
      return explicitModel;
    }
    return slotModel;
  }

  async addWorker(options: {
    swarmId?: string;
    name: string;
    brief: string;
    role?: string;
    model?: string;
    provider?: string;
    imageOverride?: WorkerImageOverride;
    thinkingEffort?: string;
    fork?: string;
    contextFiles?: string[];
    workspace?: WorkspaceMode;
    workspaceRoot?: string;
    author?: string;
    overridePolicy?: boolean;
  }): Promise<WorkerState> {
    await this.ensureStarted();
    const swarm = options.swarmId
      ? this.getSwarmById(options.swarmId)
      : this.activeSwarm;
    if (!swarm) {
      throw new Error(`未找到蜂群 "${options.swarmId}"`);
    }

    const name = options.name.trim().toLowerCase();
    if (
      !WORKER_NAME_REGEX.test(name) ||
      name === "all" ||
      name === "coordinator" ||
      name.startsWith("coordinator-")
    ) {
      throw new Error(
        `非法的成员名称 "${options.name}"：仅允许 1-24 位小写字母、数字、- 和 _，且不能为 all 或 coordinator`,
      );
    }
    const existing = swarm.workers[name];
    if (existing && existing.status !== "killed") {
      throw new Error(`成员 @${name} 已存在，请更换名称或直接通过看板 @${name} 对话。`);
    }

    if (options.workspaceRoot && Object.keys(swarm.workers).length === 0) {
      swarm.workspaceRoot = resolve(options.workspaceRoot);
    }

    const catalog = await this.getCatalog();
    const effectiveModel = this.resolveEffectiveModelArg({
      name,
      role: options.role,
      model: options.model,
      author: options.author,
      overridePolicy: options.overridePolicy,
    });
    const selection = resolveModelSelection(catalog, effectiveModel, options.provider);
    const mode: WorkspaceMode = options.workspace ?? "inherit";
    const prep = await prepareWorkspace(swarm.workspaceRoot, swarm.id, name, mode);

    const contextChunks: string[] = [];
    const forkSource = options.fork?.trim();
    if (forkSource) {
      if (forkSource.toLowerCase() === "coordinator") {
        const ctx = buildCoordinatorForkContext(swarm.conversationId);
        if (ctx) contextChunks.push(ctx);
      } else {
        const ctx = buildWorkerForkContext(swarm, forkSource);
        if (ctx) contextChunks.push(ctx);
      }
    }
    const cleanContextFiles = (options.contextFiles ?? [])
      .map((item) => item.trim())
      .filter(Boolean);
    const rulesCtx = buildWorkspaceRulesContext(
      prep.workspaceDir,
      cleanContextFiles.length > 0 ? cleanContextFiles : undefined,
    );
    if (rulesCtx) contextChunks.push(rulesCtx);
    const mergedContext = contextChunks.join("\n\n").slice(0, 7500);

    const now = Date.now();
    const worker: WorkerState = {
      name,
      role: options.role?.trim() || name,
      brief: options.brief,
      provider: selection.provider,
      model: selection.model,
      imageOverride:
        options.imageOverride === "on" || options.imageOverride === "off"
          ? options.imageOverride
          : undefined,
      thinkingEffort:
        options.thinkingEffort &&
        options.thinkingEffort !== "default" &&
        options.thinkingEffort.trim()
          ? options.thinkingEffort.trim()
          : undefined,
      forkFrom: forkSource || undefined,
      contextFiles: cleanContextFiles.length > 0 ? cleanContextFiles : undefined,
      inheritedContext: mergedContext || undefined,
      workspaceMode: mode,
      workspaceDir: prep.workspaceDir,
      branchName: prep.branchName,
      worktreePath: prep.worktreePath,
      status: "waiting",
      currentActivity: "已就位，准备启动任务",
      createdAt: now,
      updatedAt: now,
      lastReadSeq: 0,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cacheReadTokens: 0,
        reasoningTokens: 0,
      },
      liveTrace: [],
      nativeConvId: deterministicWorkerUuid(swarm.id, name),
      nativeStepIndex: 0,
    };

    swarm.workers[name] = worker;
    // 添加新成员视为人工/总控发起的新一轮调度，重置自动互@计数
    swarm.autoWakeCount = 0;

    // 在共享看板记录公开派单帖（不二次触发自动唤醒，因为下面直接显式唤醒）
    this.appendMessage(swarm, {
      author: options.author ?? "coordinator",
      authorKind: options.author && options.author !== "coordinator" ? "worker" : "coordinator",
      content: `@${name} 分配任务（模型：${worker.model}，工作区：${worker.workspaceMode}）：\n${options.brief}`,
      autoWake: false,
    });

    this.writeWorkerPatchFile(swarm, worker, catalog);
    syncNativeSwarmView(swarm);
    saveSwarmState(swarm);

    const initialPrompt = [
      `你是蜂群「${swarm.title}」中的成员 @${worker.name}（角色：${worker.role}）。`,
      `你的工作目录是：${worker.workspaceDir}`,
      "",
      "【你的任务与职责】",
      options.brief,
      "",
      "【蜂群协作规范】",
      "1. 你可以先调用 mcp__swarm__team_status 和 mcp__swarm__board_read 查看当前团队和看板上下文。",
      "2. 在工作目录中完成调研、编码或审查工作。",
      "3. 完成后，**必须**调用 mcp__swarm__board_post 把你的结论、改动的路径或审查意见发布到共享看板。",
      "4. 若需要其他队友接力或审查，在 board_post 正文中写 `@<成员名>`（或 `@all`），系统会自动唤醒对方继续处理，无需向人类确认；**发帖 @对方 后请立即结束本轮回到待命状态**，严禁调用 wait_agent、spawn_teammate、team_task_* 或 send_message 原地等待队友（系统会在对方 @你 时自动唤醒你开启下一轮）。",
      "5. 若你的任务已彻底完成且无需他人继续处理，建议最终帖正文以 `[done] ` 开头，且不要在正文中无关地书写 `@队友名`（以免触发多余的自动唤醒）。",
    ].join("\n");

    this.triggerWorkerRun(swarm, worker, initialPrompt);
    return worker;
  }

  postMessage(options: {
    swarmId?: string;
    author: string;
    authorKind: BoardMessage["authorKind"];
    content: string;
    authorModel?: string;
  }): { message: BoardMessage; woken: string[]; skippedReason?: string } {
    const swarm = options.swarmId
      ? this.getSwarmById(options.swarmId)
      : this.activeSwarm;
    if (!swarm) {
      throw new Error(`未找到蜂群 "${options.swarmId}"`);
    }

    if (options.authorKind === "human" || options.authorKind === "coordinator") {
      swarm.autoWakeCount = 0;
    }

    const res = this.appendMessage(swarm, {
      author: options.author,
      authorKind: options.authorKind,
      authorModel: options.authorModel,
      content: options.content,
      autoWake: true,
    });
    saveSwarmState(swarm);
    return res;
  }

  private extractMentions(swarm: SwarmState, content: string, author: string): string[] {
    const activeNames = new Set(
      Object.values(swarm.workers)
        .filter((w) => w.status !== "killed")
        .map((w) => w.name),
    );
    const mentioned = new Set<string>();
    for (const match of content.matchAll(MENTION_REGEX)) {
      const target = match[1].toLowerCase();
      if (target === "all") {
        for (const name of activeNames) {
          if (name !== author) mentioned.add(name);
        }
      } else if (target === "coordinator" && author !== "coordinator") {
        mentioned.add("coordinator");
      } else if (activeNames.has(target) && target !== author) {
        mentioned.add(target);
      } else {
        const trimmed = target.replace(/[-_]+$/, "");
        if (trimmed && activeNames.has(trimmed) && trimmed !== author) {
          mentioned.add(trimmed);
        }
      }
    }
    return [...mentioned];
  }

  private appendMessage(
    swarm: SwarmState,
    options: {
      author: string;
      authorKind: BoardMessage["authorKind"];
      authorModel?: string;
      content: string;
      autoWake: boolean;
      syntheticCloseout?: boolean;
    },
  ): { message: BoardMessage; woken: string[]; skippedReason?: string } {
    const mentions = this.extractMentions(swarm, options.content, options.author);
    const message: BoardMessage = {
      seq: swarm.nextSeq++,
      id: randomUUID(),
      ts: Date.now(),
      author: options.author,
      authorKind: options.authorKind,
      authorModel: options.authorModel,
      content: options.content,
      mentions,
      ...(options.syntheticCloseout ? { syntheticCloseout: true } : {}),
    };
    swarm.messages.push(message);
    if (swarm.messages.length > 300) {
      swarm.messages.splice(0, swarm.messages.length - 300);
    }

    const woken: string[] = [];
    let skippedReason: string | undefined;

    if (options.autoWake && mentions.length > 0) {
      for (const targetName of mentions) {
        if (targetName === "coordinator") continue;
        const target = swarm.workers[targetName];
        if (!target || target.status === "killed") continue;

        if (options.authorKind === "worker") {
          if (swarm.autoWakeCount >= swarm.maxAutoWakes) {
            skippedReason = `已达到自动互@唤醒上限 (${swarm.maxAutoWakes} 次)，已暂停自动唤醒；可在界面点击发帖或提高上限继续。`;
            break;
          }
          swarm.autoWakeCount += 1;
        }

        const wakePrompt = [
          `收到来自 @${options.author} 的看板消息（seq #${message.seq}）：`,
          "",
          options.content,
          "",
          "请先调用 mcp__swarm__board_read 查看完整上下文（如有必要），处理完成后通过 mcp__swarm__board_post 回复你的结果；若需他人继续处理，请在正文 @对方名字 并立即结束本轮回到待命（严禁调用 wait_agent 等工具原地等待）。",
        ].join("\n");

        this.triggerWorkerRun(swarm, target, wakePrompt);
        woken.push(targetName);
      }

      if (skippedReason) {
        swarm.messages.push({
          seq: swarm.nextSeq++,
          id: randomUUID(),
          ts: Date.now(),
          author: "system",
          authorKind: "system",
          content: `⚠️ @coordinator ${skippedReason}`,
          mentions: ["coordinator"],
        });
      }
    }

    syncNativeSwarmView(swarm);
    this.notifyIdleWaiters();
    return { message, woken, skippedReason };
  }

  async switchWorkerModel(
    workerName: string,
    newModel: string,
    swarmId?: string,
  ): Promise<WorkerState> {
    const swarm = swarmId ? this.getSwarmById(swarmId) : this.activeSwarm;
    if (!swarm) throw new Error(`未找到蜂群 "${swarmId}"`);
    const worker = swarm.workers[workerName.toLowerCase()];
    if (!worker || worker.status === "killed") {
      throw new Error(`成员 @${workerName} 不存在或已被销毁`);
    }
    if (worker.status === "working") {
      throw new Error(`成员 @${worker.name} 正在执行中，请先中断或等待完成后再切换模型`);
    }

    const catalog = await this.getCatalog();
    const selection = resolveModelSelection(catalog, newModel);
    const oldModel = worker.model;
    worker.provider = selection.provider;
    worker.model = selection.model;
    worker.updatedAt = Date.now();
    this.writeWorkerPatchFile(swarm, worker, catalog);

    this.appendMessage(swarm, {
      author: "system",
      authorKind: "system",
      content: `已将 @${worker.name} 的底层模型从 ${oldModel} 切换为 ${worker.model}（保留原会话上下文）。`,
      autoWake: false,
    });
    saveSwarmState(swarm);
    return worker;
  }

  async updateWorkerOptions(
    workerName: string,
    options: { imageOverride?: WorkerImageOverride; thinkingEffort?: string },
    swarmId?: string,
  ): Promise<WorkerState> {
    const swarm = swarmId ? this.getSwarmById(swarmId) : this.activeSwarm;
    if (!swarm) throw new Error(`未找到蜂群 "${swarmId}"`);
    const worker = swarm.workers[workerName.toLowerCase()];
    if (!worker || worker.status === "killed") {
      throw new Error(`成员 @${workerName} 不存在或已被销毁`);
    }
    if (worker.status === "working") {
      throw new Error(`成员 @${worker.name} 正在执行中，请先中断或等待完成后再调整能力开关`);
    }

    if (options.imageOverride !== undefined) {
      worker.imageOverride =
        options.imageOverride === "on" || options.imageOverride === "off"
          ? options.imageOverride
          : undefined;
    }
    if (options.thinkingEffort !== undefined) {
      worker.thinkingEffort =
        options.thinkingEffort &&
        options.thinkingEffort !== "default" &&
        options.thinkingEffort.trim()
          ? options.thinkingEffort.trim()
          : undefined;
    }
    worker.updatedAt = Date.now();
    const catalog = await this.getCatalog();
    this.writeWorkerPatchFile(swarm, worker, catalog);

    const imgLabel =
      worker.imageOverride === "on"
        ? "开启"
        : worker.imageOverride === "off"
          ? "关闭"
          : "默认";
    const thinkLabel = worker.thinkingEffort ?? "默认";
    this.appendMessage(swarm, {
      author: "system",
      authorKind: "system",
      content: `已更新 @${worker.name} 临时能力覆写：识图=${imgLabel} · 推理=${thinkLabel}（仅作用于本次蜂群，不改桌面配置）。`,
      autoWake: false,
    });
    saveSwarmState(swarm);
    return worker;
  }

  interruptWorker(workerName: string, swarmId?: string): WorkerState {
    const swarm = swarmId ? this.getSwarmById(swarmId) : this.activeSwarm;
    if (!swarm) throw new Error(`未找到蜂群 "${swarmId}"`);
    const worker = swarm.workers[workerName.toLowerCase()];
    if (!worker) throw new Error(`成员 @${workerName} 不存在`);

    const key = `${swarm.id}:${worker.name}`;
    const child = this.runningChildren.get(key);
    worker.pendingWakePrompt = undefined;
    this.workerBlockingWaitTool.delete(key);
    this.wakePreemptedKeys.delete(key);
    if (child) {
      killProcessTree(child);
      this.runningChildren.delete(key);
      this.workerLastEventAt.delete(key);
      this.workerStallAlertCount.delete(key);
      this.workerLastStallAlertAt.delete(key);
    }
    if (worker.status === "working") {
      worker.status = "waiting";
      worker.currentActivity = "已被手动中断，等待指令";
      worker.updatedAt = Date.now();
      this.pushTrace(worker, "system", "手动中断执行");
      emitNativeWorkerWaiting(swarm, worker);
      syncNativeSwarmView(swarm);
      saveSwarmState(swarm);
      this.notifyIdleWaiters();
    }
    return worker;
  }

  interruptAllWorkers(swarmId?: string): WorkerState[] {
    const swarm = swarmId ? this.getSwarmById(swarmId) : this.activeSwarm;
    if (!swarm) throw new Error(`未找到蜂群 "${swarmId}"`);
    const targets = Object.values(swarm.workers).filter(
      (w) => w.status === "working" || Boolean(w.pendingWakePrompt),
    );
    const interrupted: WorkerState[] = [];
    for (const worker of targets) {
      interrupted.push(this.interruptWorker(worker.name, swarm.id));
    }
    return interrupted;
  }

  async mergeWorker(
    workerName: string,
    swarmId?: string,
  ): Promise<{ mergedFiles: number; message: string }> {
    const swarm = swarmId ? this.getSwarmById(swarmId) : this.activeSwarm;
    if (!swarm) throw new Error(`未找到蜂群 "${swarmId}"`);
    const worker = swarm.workers[workerName.toLowerCase()];
    if (!worker) throw new Error(`成员 @${workerName} 不存在`);
    if (worker.status === "working") {
      throw new Error(`成员 @${worker.name} 仍在工作中，请等待其空闲后再合并。`);
    }

    const res = await mergeWorkerWorkspace(worker, swarm.workspaceRoot);
    this.appendMessage(swarm, {
      author: "system",
      authorKind: "system",
      content: res.message,
      autoWake: false,
    });
    saveSwarmState(swarm);
    return res;
  }

  async killWorker(workerName: string, swarmId?: string): Promise<WorkerState> {
    const swarm = swarmId ? this.getSwarmById(swarmId) : this.activeSwarm;
    if (!swarm) throw new Error(`未找到蜂群 "${swarmId}"`);
    const worker = swarm.workers[workerName.toLowerCase()];
    if (!worker) throw new Error(`成员 @${workerName} 不存在`);

    this.interruptWorker(worker.name, swarm.id);
    await cleanupWorkerWorkspace(worker, swarm.workspaceRoot);
    worker.status = "killed";
    worker.currentActivity = "已解散并清理工作区";
    worker.updatedAt = Date.now();
    this.appendMessage(swarm, {
      author: "system",
      authorKind: "system",
      content: `成员 @${worker.name} 已解散。`,
      autoWake: false,
    });
    saveSwarmState(swarm);
    this.notifyIdleWaiters();
    return worker;
  }

  finishSwarm(
    summary?: string,
    swarmId?: string,
  ): { swarm: SwarmState; message: BoardMessage } {
    const swarm = swarmId ? this.getSwarmById(swarmId) : this.activeSwarm;
    if (!swarm) {
      throw new Error(`未找到蜂群 "${swarmId ?? ""}"`);
    }
    const working = Object.values(swarm.workers)
      .filter((w) => w.status === "working" || Boolean(w.pendingWakePrompt))
      .map((w) => `@${w.name}`);
    if (working.length > 0) {
      throw new Error(
        `仍有成员正在执行或排队唤醒 (${working.join(", ")})，请先调用 wait 等待全员空闲或 interrupt 后再结案。`,
      );
    }

    const problems = closeoutProblems(swarm);
    if (problems.length) throw Error("Cannot finish: " + problems.join("; "));

    // Mirror Done into the native panel only after the actual gate passes.
    // 自动兜底：确保所有非 killed 成员的最后一条看板消息均以 [done] 开头，
    // 这样结案后即使主对话（coordinator）后续处于忙碌状态，官方面板也不会跳回 Running / In review。
    const donePrefixRe = /^(@[A-Za-z0-9_-]+[\s,:–—-]*)*(?:\*\*|\*|`|_)?\[done\]/i;
    for (const worker of Object.values(swarm.workers)) {
      if (worker.status === "killed") continue;
      let lastMsg: BoardMessage | undefined;
      for (let i = swarm.messages.length - 1; i >= 0; i -= 1) {
        if (swarm.messages[i].author === worker.name) {
          lastMsg = swarm.messages[i];
          break;
        }
      }
      if (!donePrefixRe.test((lastMsg?.content ?? "").trim())) {
        this.appendMessage(swarm, {
          author: worker.name,
          authorKind: "worker",
          authorModel: worker.model,
          content: lastMsg ? `[done] 任务已完成（详见 #${lastMsg.seq}）。` : "[done] 任务已完成。",
          autoWake: false,
          syntheticCloseout: true,
        });
      }
    }

    const trimmed = (summary ?? "").trim();
    const content = trimmed
      ? /^\[done\]/i.test(trimmed)
        ? trimmed
        : `[done] ${trimmed}`
      : "[done] 蜂群任务已全部完成并收尾。";

    const res = this.appendMessage(swarm, {
      author: "coordinator",
      authorKind: "coordinator",
      content,
      autoWake: false,
    });

    // 让所有非 killed 成员的已读序号追平到最新结案帖，官方面板同步呈现完结态
    for (const worker of Object.values(swarm.workers)) {
      if (worker.status !== "killed") {
        worker.lastReadSeq = Math.max(worker.lastReadSeq ?? 0, res.message.seq);
      }
    }
    syncNativeSwarmView(swarm);
    saveSwarmState(swarm);
    return { swarm, message: res.message };
  }

  wakeWorkerManually(workerName: string, prompt?: string, swarmId?: string): WorkerState {
    const swarm = swarmId ? this.getSwarmById(swarmId) : this.activeSwarm;
    if (!swarm) throw new Error(`未找到蜂群 "${swarmId}"`);
    const worker = swarm.workers[workerName.toLowerCase()];
    if (!worker || worker.status === "killed") {
      throw new Error(`成员 @${workerName} 不存在或已解散`);
    }
    swarm.autoWakeCount = 0;
    const text =
      prompt?.trim() ||
      "请调用 mcp__swarm__board_read 检查最新看板消息并继续处理未完成任务，完成后通过 mcp__swarm__board_post 汇报。";
    this.triggerWorkerRun(swarm, worker, text);
    return worker;
  }

  async waitForIdle(options: {
    swarmId?: string;
    timeoutSec?: number;
    workerName?: string;
    wakeOnCoordinator?: boolean;
  }): Promise<{
    settled: boolean;
    workingWorkers: string[];
    wokeByCoordinator?: BoardMessage;
    state: SwarmState;
  }> {
    const swarm = options.swarmId
      ? this.getSwarmById(options.swarmId)
      : this.activeSwarm;
    if (!swarm) throw new Error(`未找到蜂群 "${options.swarmId}"`);

    const timeoutMs = Math.max(1, Math.min(3600, options.timeoutSec ?? 120)) * 1000;
    const deadline = Date.now() + timeoutMs;
    const baselineSeq = swarm.nextSeq - 1;
    const enableCoordinatorWake = options.wakeOnCoordinator !== false;

    const getWorking = (): string[] => {
      return Object.values(swarm.workers)
        .filter((w) => {
          if (options.workerName && w.name !== options.workerName.toLowerCase()) {
            return false;
          }
          return w.status === "working" || Boolean(w.pendingWakePrompt);
        })
        .map((w) => w.name);
    };

    const findCoordinatorPing = (): BoardMessage | undefined => {
      if (!enableCoordinatorWake) return undefined;
      for (let i = swarm.messages.length - 1; i >= 0; i -= 1) {
        const m = swarm.messages[i];
        if (m.seq <= baselineSeq) break;
        if (m.authorKind === "coordinator") continue;
        if (
          m.mentions.includes("coordinator") ||
          /(?<![a-zA-Z0-9._-])@coordinator(?![a-zA-Z0-9_-])/i.test(m.content)
        ) {
          return m;
        }
      }
      return undefined;
    };

    while (true) {
      const working = getWorking();
      if (working.length === 0) {
        return { settled: true, workingWorkers: [], state: swarm };
      }
      const ping = findCoordinatorPing();
      if (ping) {
        return {
          settled: false,
          workingWorkers: working,
          wokeByCoordinator: ping,
          state: swarm,
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { settled: false, workingWorkers: working, state: swarm };
      }

      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(() => {
          this.idleWaiters.delete(onNotify);
          resolveWait();
        }, Math.min(remaining, 1500));

        const onNotify = () => {
          clearTimeout(timer);
          this.idleWaiters.delete(onNotify);
          resolveWait();
        };
        this.idleWaiters.add(onNotify);
      });
    }
  }

  private notifyIdleWaiters(): void {
    for (const cb of [...this.idleWaiters]) {
      cb();
    }
  }

  async getAllChanges(
    swarmId?: string,
  ): Promise<Record<string, WorkspaceFileChange[]>> {
    const swarm = swarmId ? this.getSwarmById(swarmId) : this.activeSwarm;
    if (!swarm) return {};
    const out: Record<string, WorkspaceFileChange[]> = {};
    for (const worker of Object.values(swarm.workers)) {
      if (worker.status === "killed") continue;
      out[worker.name] = await getWorkspaceChanges(worker);
    }
    return out;
  }

  private getWorkerPatchPath(swarm: SwarmState, worker: WorkerState): string {
    return join(PATCHES_ROOT, swarm.id, `${worker.name}.patch.yml`);
  }

  private writeWorkerPatchFile(
    swarm: SwarmState,
    worker: WorkerState,
    catalog?: DshCatalog,
    reviewToken?: string,
  ): string {
    const patchPath = this.getWorkerPatchPath(swarm, worker);
    mkdirSync(dirname(patchPath), { recursive: true });
    const bridgePath = resolveWorkerBridgePath();

    const personaParts = [
      `你是 Antigravity DSH 蜂群「${swarm.title}」中的专业成员 @${worker.name}（角色：${worker.role}）。`,
      `当前工作目录：${worker.workspaceDir}。`,
      "团队共享看板通过 MCP 工具 mcp__swarm__* 访问：board_read 读取历史、board_post 发帖（正文写 @成员名 或 @all 可直接唤醒队友）、team_status 查看全员状态、spawn_helper 招募助手。",
      "【协作方式铁律】蜂群成员之间只能通过共享看板 mcp__swarm__board_post（写 `@成员名`）和 mcp__swarm__board_read 异步接力协作；**严禁调用** DSH 内置的 `wait_agent`、`spawn_teammate`、`team_task_*` 或 `send_message` 等待或联系队友！发帖 `@对方` 后必须立即结束本轮回到待命状态，对方 `@你` 时系统会自动唤醒你进入下一轮。",
      "【严禁无故 @coordinator】正常的阶段性进度汇报与队友交接直接发看板即可（用户会在 Swarm 面板实时查看），严禁写 @coordinator 打扰沉睡中的总控；只有在真正卡死需要总控拍板、或整项任务全部完工等待最终验收时，才允许在看板中写 @coordinator。",
      "若任务涉及前端/UI/视觉产出且生成了验收截图，可在 board_post 单独一行写 `Screenshot: <图片路径> | <简短变化说明>`，系统会自动同步到官方 Overview 与面板预览。",
      "若被指定为独立 reviewer，从看板确认任务 ID、候选 SHA 和 revision，验完通过 mcp__swarm__closeout_review 交结论及证据；[done] 不能代替回执。",
      "务必在完成阶段性工作或最终结论后调用 mcp__swarm__board_post，不要只把关键交付写在普通输出里；当所有工作彻底完结且无需他人接力时，最终帖建议以 `[done] ` 开头并避免无关 `@` 队友。",
    ];
    if (worker.inheritedContext) {
      personaParts.push("", worker.inheritedContext);
    }
    const personaPrefix = personaParts.join("\n");

    const providerOverrideEntries: Array<Record<string, unknown>> = [];
    const isWorkbuddy =
      worker.provider === "workbuddy" || worker.provider === "workbuddy-global";

    if (isWorkbuddy && catalog?.rawWorkbuddyConfig) {
      const wbConfig = structuredClone(catalog.rawWorkbuddyConfig);
      const targetRegionKey =
        worker.provider === "workbuddy-global" ? "global" : "cn";
      const regions = wbConfig.regions as
        | Record<
            string,
            {
              enabled?: boolean;
              enabledModelIds?: string[];
              imageModelIds?: string[];
              imageSelectionExplicit?: boolean;
              defaultThinkingEfforts?: Record<string, string>;
            }
          >
        | undefined;
      if (regions && typeof regions === "object") {
        const region = regions[targetRegionKey];
        if (region) {
          region.enabled = true;
          const list = Array.isArray(region.enabledModelIds)
            ? [...region.enabledModelIds]
            : [];
          if (!list.includes(worker.model)) {
            list.push(worker.model);
          }
          region.enabledModelIds = list;

          // 蜂群级临时识图覆写（仅写入该 Worker 的独立 patch，绝不修改桌面端）
          if (worker.imageOverride === "on" || worker.imageOverride === "off") {
            region.imageSelectionExplicit = true;
            const imgList = Array.isArray(region.imageModelIds)
              ? region.imageModelIds.filter((id) => id !== worker.model)
              : [];
            if (worker.imageOverride === "on") {
              imgList.push(worker.model);
            }
            region.imageModelIds = imgList;
          }

          // 蜂群级临时默认推理强度覆写
          if (worker.thinkingEffort && worker.thinkingEffort !== "default") {
            const efforts =
              region.defaultThinkingEfforts &&
              typeof region.defaultThinkingEfforts === "object"
                ? { ...region.defaultThinkingEfforts }
                : {};
            efforts[worker.model] = worker.thinkingEffort;
            region.defaultThinkingEfforts = efforts;
          }
        }
      }
      providerOverrideEntries.push({
        id: "dsh-connect-workbuddy",
        config: wbConfig,
      });
    }

    // 继承桌面端同名第三方反代/自定义 provider 插件配置
    if (catalog?.desktopPluginConfigs) {
      for (const [pluginId, cfg] of Object.entries(catalog.desktopPluginConfigs)) {
        providerOverrideEntries.push({
          id: pluginId,
          config: structuredClone(cfg),
        });
      }
    }

    // 非 WorkBuddy 场景（如官方 API 或第三方反代）自动开启 credentials 插件读取本地保存的 API Key
    if (!isWorkbuddy) {
      providerOverrideEntries.push({
        id: "credentials",
        disabled: false,
      });
    }

    // 禁用冲突的 DSH 内部实验性 agent-team 插件，避免模型误用 wait_agent 阻塞外部蜂群共享看板协作
    for (const conflictId of catalog?.conflictingTeamPluginIds ?? []) {
      providerOverrideEntries.push({
        id: conflictId,
        disabled: true,
      });
    }

    const patchDoc: Array<Record<string, unknown>> = [
      ...providerOverrideEntries,
      {
        id: "agent-default-model",
        config: {
          provider: worker.provider,
          model: worker.model,
        },
      },
      {
        id: "system-prompt",
        config: {
          personaPrefix,
        },
      },
      {
        insert: [
          {
            id: "mcp-swarm-board",
            name: "@deepseek-ai/dsh-mcp-client",
            config: {
              serverName: "swarm",
              transport: "stdio",
              command: process.execPath,
              args: [
                bridgePath,
                "--api",
                this.internalApiUrl,
                "--swarm",
                swarm.id,
                "--worker",
                worker.name,
                ...(reviewToken ? ["--review-token", reviewToken] : []),
              ],
            },
          },
        ],
      },
    ];

    writeFileSync(patchPath, yaml.dump(patchDoc, { lineWidth: 120 }), "utf8");
    return patchPath;
  }

  private pushTrace(
    worker: WorkerState,
    kind: TraceEntry["kind"],
    summary: string,
    detail?: string,
  ): void {
    worker.liveTrace.push({
      id: randomUUID().slice(0, 8),
      ts: Date.now(),
      kind,
      summary,
      detail: detail && detail.length > 2000 ? `${detail.slice(0, 2000)}...` : detail,
    });
    clampTrace(worker.liveTrace);
  }

  private buildErrorAlertContent(
    swarmId: string,
    workerName: string,
    detail: string,
  ): { content: string; shouldWakeCoordinator: boolean } {
    const rawDebounce = process.env.DSH_SWARM_ERROR_ALERT_DEBOUNCE_SEC;
    const debounceSec =
      rawDebounce !== undefined && rawDebounce.trim() !== ""
        ? Math.max(0, Number(rawDebounce) || 0)
        : 15;
    const debounceMs = debounceSec * 1000;
    const now = Date.now();
    const lastAt = this.swarmLastErrorAlertAt.get(swarmId) ?? 0;
    if (debounceMs > 0 && now - lastAt < debounceMs) {
      return {
        content: `[执行异常] 成员 @${workerName} ${detail}（${debounceSec}s 内已有异常通知主控，本条静默记录）`,
        shouldWakeCoordinator: false,
      };
    }
    this.swarmLastErrorAlertAt.set(swarmId, now);
    return {
      content: `[执行异常] @coordinator 成员 @${workerName} ${detail}`,
      shouldWakeCoordinator: true,
    };
  }

  private preemptBlockingWaitForWake(
    swarm: SwarmState,
    worker: WorkerState,
    key: string,
  ): boolean {
    const waitTool = this.workerBlockingWaitTool.get(key);
    const child = this.runningChildren.get(key);
    if (!waitTool || !child || !worker.pendingWakePrompt) {
      return false;
    }
    this.wakePreemptedKeys.add(key);
    this.workerBlockingWaitTool.delete(key);
    this.pushTrace(
      worker,
      "system",
      `检测到成员阻塞在 ${waitTool} 且收到新 @消息，自动中断等待并立即唤醒`,
    );
    killProcessTree(child);
    return true;
  }

  private triggerWorkerRun(
    swarm: SwarmState,
    worker: WorkerState,
    prompt: string,
  ): void {
    const key = `${swarm.id}:${worker.name}`;
    if (worker.status === "working" || this.runningChildren.has(key)) {
      worker.pendingWakePrompt = worker.pendingWakePrompt
        ? `${worker.pendingWakePrompt}\n\n---\n${prompt}`
        : prompt;
      worker.currentActivity = "有新 @消息排队，等待当前轮次完成";
      worker.updatedAt = Date.now();
      this.preemptBlockingWaitForWake(swarm, worker, key);
      saveSwarmState(swarm);
      return;
    }

    // A new implementation/rework invalidates prior signoff, even if the file is not rebuilt yet.
    if (swarm.closeout && (swarm.closeoutStop || worker.role.trim().toLowerCase() !== "reviewer")) {
      swarm.closeout = { ...swarm.closeout, revision: swarm.closeout.revision + 1, reviews: {} };
    }
    delete swarm.closeoutStop;
    worker.status = "working";
    worker.lastError = undefined;
    worker.currentActivity = `正在启动 (${worker.model})...`;
    worker.updatedAt = Date.now();
    this.pushTrace(worker, "system", `启动轮次 (${worker.model})`, prompt);
    emitNativeWorkerStart(swarm, worker);
    syncNativeSwarmView(swarm);
    saveSwarmState(swarm);

    this.spawnDshWorker(swarm, worker, prompt).catch((err) => {
      this.reviewRunTokens.delete(key);
      worker.status = "error";
      worker.lastError = err instanceof Error ? err.message : String(err);
      worker.currentActivity = `异常: ${worker.lastError}`;
      worker.updatedAt = Date.now();
      this.pushTrace(worker, "error", "子进程启动失败", worker.lastError);
      emitNativeWorkerError(swarm, worker, worker.lastError);
      const alert = this.buildErrorAlertContent(
        swarm.id,
        worker.name,
        `子进程启动失败：${worker.lastError}`,
      );
      this.appendMessage(swarm, {
        author: worker.name,
        authorKind: "worker",
        authorModel: worker.model,
        content: alert.content,
        autoWake: false,
      });
      syncNativeSwarmView(swarm);
      saveSwarmState(swarm);
      this.notifyIdleWaiters();
    });
  }

  private async spawnDshWorker(
    swarm: SwarmState,
    worker: WorkerState,
    prompt: string,
  ): Promise<void> {
    await this.ensureStarted();
    const catalog = await this.getCatalog();
    const reviewKey = swarm.id + ":" + worker.name;
    const reviewToken = randomUUID();
    const patchPath = this.writeWorkerPatchFile(swarm, worker, catalog, reviewToken);
    this.reviewRunTokens.set(reviewKey, reviewToken);

    const args = [
      catalog.dshBinPath,
      "--profile",
      "headless",
      "--patch",
      patchPath,
      "--json",
    ];
    if (worker.sessionId) {
      args.push("--session-id", worker.sessionId);
    }
    args.push("-");

    const key = `${swarm.id}:${worker.name}`;
    const startSeqBeforeRun = swarm.nextSeq;
    let postedDuringRun = false;
    let finalText = "";
    let lastErrorMessage = "";
    let stderrText = "";
    let lastThinkingEmitAt = 0;

    const child = spawn(process.execPath, args, {
      cwd: worker.workspaceDir,
      env: {
        ...process.env,
        DSH_HOME: catalog.dshHome,
        DSH_PERMISSION_MODE: "danger-full-access",
      },
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.runningChildren.set(key, child);
    this.workerLastEventAt.set(key, Date.now());
    this.workerStallAlertCount.delete(key);
    this.workerLastStallAlertAt.delete(key);

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      this.workerLastEventAt.set(key, Date.now());
      this.workerStallAlertCount.delete(key);
      this.workerLastStallAlertAt.delete(key);
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      const evType = typeof ev.type === "string" ? ev.type : "";
      if (evType === "session" && typeof ev.sessionId === "string") {
        worker.sessionId = ev.sessionId;
        worker.currentActivity = `已连接会话 ${ev.sessionId.slice(0, 14)}...`;
        this.pushTrace(worker, "session", `会话 ${ev.sessionId}`);
        saveSwarmState(swarm);
      } else if (evType === "status") {
        const phase = typeof ev.phase === "string" ? ev.phase : "";
        if (phase === "turn_start") {
          worker.currentActivity = "思考并规划中...";
        } else if (phase === "step_end" && ev.usage && typeof ev.usage === "object") {
          const u = ev.usage as Record<string, unknown>;
          worker.usage.inputTokens += typeof u.inputTokens === "number" ? u.inputTokens : 0;
          worker.usage.outputTokens += typeof u.outputTokens === "number" ? u.outputTokens : 0;
          worker.usage.totalTokens += typeof u.totalTokens === "number" ? u.totalTokens : 0;
          worker.usage.cacheReadTokens +=
            typeof u.cacheReadTokens === "number" ? u.cacheReadTokens : 0;
          worker.usage.reasoningTokens +=
            typeof u.reasoningTokens === "number" ? u.reasoningTokens : 0;
          saveSwarmState(swarm);
        }
      } else if (evType === "thinking" && typeof ev.text === "string") {
        const snippet = extractThinkingSnippet(ev.text, worker.model);
        worker.currentActivity = `思考: ${snippet}`;
        this.pushTrace(worker, "thinking", "推理思考", ev.text);
        const now = Date.now();
        if (now - lastThinkingEmitAt > 2000) {
          lastThinkingEmitAt = now;
          emitNativeWorkerActivity(swarm, worker, {
            toolName: "dsh_thinking",
            summary: snippet,
            thinkingHeading: snippet,
          });
        }
      } else if (evType === "text" && typeof ev.text === "string") {
        worker.currentActivity = "生成回复中...";
        this.pushTrace(worker, "text", "输出文本", ev.text);
      } else if (evType === "tool_call") {
        const tool = typeof ev.tool === "string" ? ev.tool : "unknown";
        const detail = formatToolActivitySummary(tool, ev.input);
        worker.currentActivity = detail;
        if (tool.includes("board_post")) {
          postedDuringRun = true;
        }
        emitNativeWorkerActivity(swarm, worker, {
          toolName: tool,
          summary: `${worker.model} · ${detail}`,
        });
        this.pushTrace(
          worker,
          "tool_call",
          `调用工具 ${tool}`,
          ev.input ? JSON.stringify(ev.input) : undefined,
        );
        if (isBlockingWaitTool(tool)) {
          this.workerBlockingWaitTool.set(key, tool);
          if (worker.pendingWakePrompt) {
            this.preemptBlockingWaitForWake(swarm, worker, key);
          }
        }
      } else if (evType === "tool_result") {
        this.workerBlockingWaitTool.delete(key);
        const status = typeof ev.status === "string" ? ev.status : "completed";
        const resultStr = typeof ev.result === "string" ? ev.result : "";
        this.pushTrace(worker, "tool_result", `工具返回 (${status})`, resultStr);
      } else if (evType === "final" && typeof ev.text === "string") {
        this.workerBlockingWaitTool.delete(key);
        finalText = ev.text;
        this.pushTrace(worker, "final", "本轮输出完成", ev.text);
      } else if (evType === "error" && typeof ev.message === "string") {
        lastErrorMessage = ev.message;
        this.pushTrace(worker, "error", "执行出错", ev.message);
      }
      worker.updatedAt = Date.now();
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
      if (stderrText.length > 8000) {
        stderrText = stderrText.slice(-8000);
      }
    });

    child.stdin.write(prompt);
    child.stdin.end();

    const exitCode = await new Promise<number | null>((resolveExit) => {
      child.once("close", (code) => resolveExit(code));
      child.once("error", (err) => {
        lastErrorMessage = err.message;
        resolveExit(1);
      });
    });

    this.runningChildren.delete(key);
    this.reviewRunTokens.delete(key);
    this.workerLastEventAt.delete(key);
    this.workerStallAlertCount.delete(key);
    this.workerLastStallAlertAt.delete(key);
    this.workerBlockingWaitTool.delete(key);
    const wasWakePreempted = this.wakePreemptedKeys.delete(key);

    // 如果已经被手动 kill 或中断并清空状态，尊重当前状态
    if (worker.status === "killed") {
      saveSwarmState(swarm);
      this.notifyIdleWaiters();
      return;
    }

    // 检查运行期间该 worker 是否至少发过一次看板消息
    const postedInBoard =
      postedDuringRun ||
      swarm.messages.some(
        (m) => m.seq >= startSeqBeforeRun && m.author === worker.name,
      );

    if (wasWakePreempted) {
      worker.status = "waiting";
      worker.currentActivity = "已中断无效等待，准备处理新 @消息...";
      emitNativeWorkerWaiting(swarm, worker);
      syncNativeSwarmView(swarm);
    } else if (exitCode === 0) {
      worker.status = "waiting";
      worker.currentActivity = "待命中（已完成本轮）";
      emitNativeWorkerWaiting(swarm, worker);
      syncNativeSwarmView(swarm);
      if (!postedInBoard && finalText.trim()) {
        // 兜底：若模型忘了调 board_post，把其 finalText 同步到看板，并允许正文里的 @mention 生效
        this.appendMessage(swarm, {
          author: worker.name,
          authorKind: "worker",
          authorModel: worker.model,
          content: finalText.trim(),
          autoWake: true,
        });
      }
    } else if (worker.status === "working") {
      // 如果仍然处于 working 且退出码非 0，则标记 error
      worker.status = "error";
      const errMsg =
        lastErrorMessage ||
        stderrText.trim().split(/\r?\n/).slice(-3).join(" | ") ||
        `dsh 进程退出码 ${String(exitCode)}`;
      worker.lastError = errMsg;
      worker.currentActivity = `出错: ${errMsg.slice(0, 80)}`;
      emitNativeWorkerError(swarm, worker, errMsg);
      const alert = this.buildErrorAlertContent(
        swarm.id,
        worker.name,
        `执行失败：${errMsg}（请检查追踪日志、切换模型或重试）`,
      );
      this.appendMessage(swarm, {
        author: worker.name,
        authorKind: "worker",
        authorModel: worker.model,
        content: alert.content,
        autoWake: false,
      });
    }

    worker.updatedAt = Date.now();
    saveSwarmState(swarm);

    // 若排队期间又收到了新 @消息，立即继续下一轮
    const nextPrompt = worker.pendingWakePrompt;
    worker.pendingWakePrompt = undefined;
    if (nextPrompt && worker.status !== "error") {
      this.triggerWorkerRun(swarm, worker, nextPrompt);
    } else {
      saveSwarmState(swarm);
      this.notifyIdleWaiters();
    }
  }

  buildCompactStateText(swarm: SwarmState): string {
    const policy = this.getModelPolicy();
    const workers = Object.values(swarm.workers).filter((w) => w.status !== "killed");
    const lines = [
      `蜂群「${swarm.title}」(ID: ${swarm.id})`,
      `工作区: ${swarm.workspaceRoot}${swarm.conversationId ? ` | 官方面板会话: ${swarm.conversationId}` : ""} | 自动互@: ${swarm.autoWakeCount}/${swarm.maxAutoWakes}`,
      `模型策略: ${this.formatModelPolicySummary(policy)}`,
      "",
      `成员 (${workers.length}):`,
      ...(workers.length === 0
        ? ["- 暂无成员"]
        : workers.map(
            (w) =>
              `- @${w.name} [${w.status}] 模型=${w.model} 模式=${w.workspaceMode}${w.branchName ? `(${w.branchName})` : ""} Token=${w.usage.totalTokens} | ${w.currentActivity}`,
          )),
    ];

    const recentMsgs = swarm.messages.slice(-8);
    if (recentMsgs.length > 0) {
      lines.push("", `最新看板消息 (${recentMsgs.length}/${swarm.messages.length}):`);
      for (const m of recentMsgs) {
        const preview = m.content.length > 360 ? `${m.content.slice(0, 360)}...` : m.content;
        lines.push(`[#${m.seq}] ${m.author}${m.authorModel ? `(${m.authorModel})` : ""}: ${preview}`);
      }
    }
    return lines.join("\n");
  }

  async buildUiPayload(options?: {
    swarmId?: string;
    traceWorker?: string;
    refreshModels?: boolean;
  }): Promise<Record<string, unknown>> {
    const swarm = options?.swarmId
      ? this.getSwarmById(options.swarmId) ?? this.getActiveSwarm()
      : this.getActiveSwarm();
    const catalog = await this.getCatalog(options?.refreshModels ?? false);
    const changesByWorker = await this.getAllChanges(swarm.id);

    const workers = Object.values(swarm.workers)
      .filter((w) => w.status !== "killed")
      .map((w) => ({
        name: w.name,
        role: w.role,
        brief: w.brief,
        provider: w.provider,
        model: w.model,
        imageOverride: w.imageOverride ?? "default",
        thinkingEffort: w.thinkingEffort ?? "default",
        workspaceMode: w.workspaceMode,
        workspaceDir: w.workspaceDir,
        branchName: w.branchName,
        status: w.status,
        sessionId: w.sessionId,
        lastError: w.lastError,
        currentActivity: w.currentActivity,
        createdAt: w.createdAt,
        updatedAt: w.updatedAt,
        usage: w.usage,
        changes: changesByWorker[w.name] ?? [],
        liveTrace:
          options?.traceWorker === w.name ? w.liveTrace.slice(-40) : w.liveTrace.slice(-6),
      }));

    return {
      swarm: {
        id: swarm.id,
        title: swarm.title,
        workspaceRoot: swarm.workspaceRoot,
        conversationId: swarm.conversationId,
        createdAt: swarm.createdAt,
        updatedAt: swarm.updatedAt,
        maxAutoWakes: swarm.maxAutoWakes,
        autoWakeCount: swarm.autoWakeCount,
        nextSeq: swarm.nextSeq,
        closeout: swarm.closeout,
        closeoutStop: swarm.closeoutStop,
      },
      workers,
      messages: swarm.messages.slice(-100),
      swarms: this.listSwarms().slice(0, 20),
      catalog: {
        defaultProvider: catalog.defaultProvider,
        defaultModel: catalog.defaultModel,
        models: catalog.models,
      },
      modelPolicy: this.getModelPolicy(),
    };
  }

  async execDshSwarm(args: Record<string, unknown>): Promise<{
    text: string;
    structured: Record<string, unknown>;
  }> {
    const action = typeof args.action === "string" ? args.action : "status";
    let summaryText = "";

    const reqSwarmId =
      typeof args.swarmId === "string" && args.swarmId.trim()
        ? args.swarmId.trim()
        : undefined;
    const workspaceRoot =
      typeof args.workspaceRoot === "string" && args.workspaceRoot.trim()
        ? args.workspaceRoot.trim()
        : undefined;
    const conversationId =
      typeof args.conversationId === "string" && args.conversationId.trim()
        ? args.conversationId.trim()
        : undefined;
    const title =
      typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined;
    const name = typeof args.name === "string" ? args.name : undefined;
    const role = typeof args.role === "string" ? args.role : undefined;
    const brief = typeof args.brief === "string" ? args.brief : undefined;
    const model = typeof args.model === "string" ? args.model : undefined;
    const workspace =
      args.workspace === "inherit" ||
      args.workspace === "share" ||
      args.workspace === "branch"
        ? args.workspace
        : undefined;
    const plan =
      args.plan && typeof args.plan === "object" ? (args.plan as SwarmPlan) : undefined;

    let targetSwarm: SwarmState = this.activeSwarm;
    if (action !== "new" && action !== "models" && action !== "policy") {
      targetSwarm = this.resolveTargetSwarm({
        swarmId: reqSwarmId,
        conversationId,
      });
      if (workspaceRoot) {
        this.setWorkspaceRoot(workspaceRoot, targetSwarm.id);
      }
      if (conversationId && (!targetSwarm.conversationId || reqSwarmId)) {
        this.setConversationId(conversationId, targetSwarm.id);
      }
      if (typeof args.maxAutoWakes === "number") {
        this.setMaxAutoWakes(args.maxAutoWakes, targetSwarm.id);
      }
    }

    switch (action) {
      case "status": {
        summaryText = this.buildCompactStateText(targetSwarm);
        break;
      }
      case "board": {
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.max(1, Math.min(200, Math.floor(args.limit)))
            : 30;
        const sliced = targetSwarm.messages.slice(-limit);
        summaryText =
          sliced.length === 0
            ? `蜂群「${targetSwarm.title}」(#${targetSwarm.id}) 当前看板暂无消息。`
            : sliced
                .map(
                  (m) =>
                    `[#${m.seq} ${new Date(m.ts).toLocaleTimeString("zh-CN", { hour12: false })}] ${m.author}${m.authorModel ? `(${m.authorModel})` : ""}: ${m.content}`,
                )
                .join("\n\n");
        break;
      }
      case "models": {
        const catalog = await this.getCatalog(true);
        const fmtCtx = (n?: number) => {
          if (!n || n <= 0) return "";
          return n >= 1000000
            ? `${(n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1)}M`
            : `${Math.round(n / 1000)}K`;
        };
        const lines = [
          `默认模型: ${catalog.defaultProvider} / ${catalog.defaultModel}`,
          "",
          "可用模型列表:",
          ...catalog.models.map((m) => {
            const tags: string[] = [];
            if (m.enabled) tags.push("已启用");
            if (m.imageEnabled) tags.push("识图");
            else if (m.supportsImages) tags.push("支持识图-未开");
            const ctxStr = fmtCtx(m.contextBudget ?? m.contextWindow);
            if (ctxStr) tags.push(ctxStr);
            if (m.defaultThinkingEffort) tags.push(`推理:${m.defaultThinkingEffort}`);
            if (m.provider !== "workbuddy") tags.push(m.provider);
            const tagText = tags.length > 0 ? ` [${tags.join(" · ")}]` : "";
            const priceText =
              m.creditMultiplier !== undefined ? ` 倍率:${m.creditMultiplier}x` : "";
            return `- ${m.id} (${m.name})${tagText}${priceText}${m.descriptionZh ? ` — ${m.descriptionZh}` : ""}`;
          }),
        ];
        summaryText = lines.join("\n");
        break;
      }
      case "new": {
        const created = this.switchOrCreateSwarm({
          createNew: true,
          title,
          workspaceRoot,
          conversationId,
          plan,
          maxAutoWakes: typeof args.maxAutoWakes === "number" ? args.maxAutoWakes : undefined,
        });
        targetSwarm = created;
        const policySummary = this.formatModelPolicySummary(this.getModelPolicy());
        summaryText = `已新建蜂群「${created.title}」(ID: ${created.id})，工作区: ${created.workspaceRoot}${created.conversationId ? `，已绑定官方面板会话 ${created.conversationId}` : ""}，当前模型策略: ${policySummary}（若工具列表存在 dsh_swarm_panel，请调用一次 dsh_swarm_panel({}) 在右侧边栏同步打开「DSH 蜂群」交互面板）`;
        break;
      }
      case "policy": {
        const policyMode =
          args.policyMode === "auto" || args.policyMode === "custom"
            ? args.policyMode
            : undefined;
        const roleModels =
          args.roleModels && typeof args.roleModels === "object"
            ? (args.roleModels as Partial<Record<string, string>>)
            : undefined;
        const updated =
          policyMode || roleModels
            ? this.updateModelPolicy({ mode: policyMode, roles: roleModels })
            : this.getModelPolicy();
        summaryText = `当前模型分配策略: ${this.formatModelPolicySummary(updated)}\n原始配置: ${JSON.stringify(updated)}`;
        break;
      }
      case "title": {
        if (!title) {
          throw new Error("action=title 需要传入 title 参数");
        }
        const s = this.setTitle(title, targetSwarm.id);
        summaryText = `已将当前蜂群命名为「${s.title}」`;
        break;
      }
      case "plan": {
        if (!plan) {
          throw new Error("action=plan 需要传入 plan 对象");
        }
        this.setPlan(plan, targetSwarm.id);
        summaryText = `已更新官方 Swarm Overview 视图计划 (${plan.goal.title})`;
        break;
      }
      case "add": {
        if (!name || !brief) {
          throw new Error("action=add 需要传入 name 和 brief 参数");
        }
        const createdNames: string[] = [];
        const tasks = Array.isArray(args.tasks)
          ? args.tasks.filter((t): t is string => typeof t === "string")
          : undefined;
        const n = typeof args.n === "number" ? args.n : undefined;

        const overridePolicy = args.overridePolicy === true;
        const fork =
          typeof args.fork === "string" && args.fork.trim()
            ? args.fork.trim()
            : undefined;
        const contextFiles = Array.isArray(args.contextFiles)
          ? args.contextFiles.filter((f): f is string => typeof f === "string")
          : undefined;
        const imageOverride: WorkerImageOverride | undefined =
          args.imageOverride === "on" ||
          args.imageOverride === "off" ||
          args.imageOverride === "default"
            ? args.imageOverride
            : undefined;
        const thinkingEffort =
          typeof args.thinkingEffort === "string" && args.thinkingEffort.trim()
            ? args.thinkingEffort.trim()
            : undefined;

        if (tasks && tasks.length > 0) {
          for (let i = 0; i < tasks.length; i += 1) {
            const sliceName = `${name}-${i + 1}`;
            const sliceBrief = `${brief}\n\n【本次负责分片 (${i + 1}/${tasks.length})】\n${tasks[i]}`;
            const w = await this.addWorker({
              swarmId: targetSwarm.id,
              name: sliceName,
              role: role ? `${role}-${i + 1}` : sliceName,
              brief: sliceBrief,
              model,
              imageOverride,
              thinkingEffort,
              fork,
              contextFiles,
              workspace,
              workspaceRoot,
              overridePolicy,
            });
            createdNames.push(`@${w.name}(${w.model})`);
          }
        } else if (n && n > 1) {
          for (let i = 1; i <= n; i += 1) {
            const sliceName = `${name}-${i}`;
            const w = await this.addWorker({
              swarmId: targetSwarm.id,
              name: sliceName,
              role: role ? `${role}-${i}` : sliceName,
              brief,
              model,
              imageOverride,
              thinkingEffort,
              fork,
              contextFiles,
              workspace,
              workspaceRoot,
              overridePolicy,
            });
            createdNames.push(`@${w.name}(${w.model})`);
          }
        } else {
          const w = await this.addWorker({
            swarmId: targetSwarm.id,
            name,
            role,
            brief,
            model,
            imageOverride,
            thinkingEffort,
            fork,
            contextFiles,
            workspace,
            workspaceRoot,
            overridePolicy,
          });
          createdNames.push(`@${w.name}(${w.model})`);
        }
        summaryText = `已启动 DSH 蜂群成员: ${createdNames.join(", ")}。它们将在后台自主执行并通过看板互@协作，可调用 dsh_swarm(action="wait") 等待全员完成。`;
        break;
      }
      case "post": {
        const content = typeof args.content === "string" ? args.content : "";
        if (!content) {
          throw new Error("action=post 需要传入 content 参数");
        }
        const res = this.postMessage({
          swarmId: targetSwarm.id,
          author: "coordinator",
          authorKind: "coordinator",
          content,
        });
        summaryText = `已发布看板消息 (#${res.message.seq})${res.woken.length > 0 ? `，唤醒成员: ${res.woken.map((m) => `@${m}`).join(", ")}` : ""}`;
        break;
      }
      case "wait": {
        const timeoutSec = typeof args.timeoutSec === "number" ? args.timeoutSec : 180;
        const wakeOnCoordinator = args.wakeOnCoordinator !== false;
        const waitRes = await this.waitForIdle({
          swarmId: targetSwarm.id,
          timeoutSec,
          workerName: name,
          wakeOnCoordinator,
        });
        const header = waitRes.wokeByCoordinator
          ? `收到 @${waitRes.wokeByCoordinator.author} 发给 @coordinator 的消息 (#${waitRes.wokeByCoordinator.seq})，已提前唤醒总控：\n${waitRes.wokeByCoordinator.content}`
          : waitRes.settled
            ? "所有目标蜂群成员已回到待命状态。"
            : `等待超时，仍有成员执行中: ${waitRes.workingWorkers.map((m) => `@${m}`).join(", ")}`;
        summaryText = `${header}\n\n${this.buildCompactStateText(waitRes.state)}`;
        break;
      }
      case "model": {
        if (!name || !model) {
          throw new Error("action=model 需要传入 name 和 model 参数");
        }
        const w = await this.switchWorkerModel(name, model, targetSwarm.id);
        summaryText = `已将 @${w.name} 模型切换为 ${w.model}（已保留会话上下文）。`;
        break;
      }
      case "interrupt": {
        const trimmedName = name?.trim();
        if (!trimmedName || trimmedName.toLowerCase() === "all" || trimmedName === "*") {
          const stopped = this.interruptAllWorkers(targetSwarm.id);
          summaryText =
            stopped.length > 0
              ? `已批量中断 ${stopped.length} 个运行中成员: ${stopped.map((w) => `@${w.name}`).join(", ")}`
              : "当前没有正在执行或排队中的成员。";
        } else {
          const w = this.interruptWorker(trimmedName, targetSwarm.id);
          summaryText = `已中断 @${w.name} 当前任务。`;
        }
        break;
      }
      case "merge": {
        if (!name) {
          throw new Error("action=merge 需要传入 name 参数");
        }
        const res = await this.mergeWorker(name, targetSwarm.id);
        summaryText = res.message;
        break;
      }
      case "kill": {
        if (!name) {
          throw new Error("action=kill 需要传入 name 参数");
        }
        const w = await this.killWorker(name, targetSwarm.id);
        summaryText = `已解散 @${w.name} 并清理其隔离工作区。`;
        break;
      }
      case "closeout_prepare": {
        const gate = registerCloseout(targetSwarm, args.acceptance);
        this.appendMessage(targetSwarm, {
          author: "coordinator", authorKind: "coordinator", autoWake: false,
          content: "Candidate pinned for independent review: " + gate.artifact + " SHA-256 " + gate.sha256 +
            "; revision " + gate.revision + "; tasks: " + gate.tasks.map(t => t.id + " -> @" + t.reviewer).join(", "),
        });
        saveSwarmState(targetSwarm);
        summaryText = "Candidate registered: " + gate.sha256 + ", review revision " + gate.revision;
        break;
      }
      case "closeout_status": {
        const problems = closeoutProblems(targetSwarm);
        summaryText = problems.length ? "Not ready: " + problems.join("; ") : "Closeout gate ready.";
        break;
      }
      case "closeout_stop": {
        stopIncomplete(targetSwarm, args.content);
        this.appendMessage(targetSwarm, {
          author: "coordinator", authorKind: "coordinator", autoWake: false,
          content: "[stopped] Incomplete: " + targetSwarm.closeoutStop?.reason,
        });
        saveSwarmState(targetSwarm);
        summaryText = "Stopped incomplete; not marked Done.";
        break;
      }
      case "finish": {
        const content = typeof args.content === "string" ? args.content : undefined;
        const fin = this.finishSwarm(content, targetSwarm.id);
        summaryText = `已发布结案消息 (#${fin.message.seq})，官方原装 Swarm 面板已切换为全部完成态；保留现场供检视。\n${fin.message.content}`;
        break;
      }
      default:
        throw new Error(`不支持的 action: ${action}`);
    }

    const structured = await this.buildUiPayload({ swarmId: targetSwarm.id });
    return { text: summaryText, structured };
  }

  private async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    req.setTimeout(0);
    res.setTimeout(0);

    const json = (statusCode: number, payload: unknown) => {
      res.statusCode = statusCode;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(payload));
    };

    if (req.method === "GET" && req.url === "/internal/health") {
      json(200, {
        ok: true,
        pid: process.pid,
        apiUrl: this.internalApiUrl,
        requestTimeout: this.httpServer?.requestTimeout ?? null,
      });
      return;
    }

    if (req.method !== "POST") {
      res.statusCode = 405;
      res.end("Method Not Allowed");
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const body = (rawBody ? JSON.parse(rawBody) : {}) as Record<string, unknown>;

    if (req.url === "/internal/admin/exec") {
      const tool = typeof body.tool === "string" ? body.tool : "dsh_swarm";
      const args =
        body.args && typeof body.args === "object"
          ? (body.args as Record<string, unknown>)
          : body;

      if (tool === "dsh_swarm" || tool === "dsh_swarm_panel") {
        const result = await this.execDshSwarm(args);
        json(200, { ok: true, ...result });
        return;
      }

      if (tool === "app_get_state") {
        const reqSwarmId =
          typeof args.swarmId === "string" && args.swarmId.trim()
            ? args.swarmId.trim()
            : undefined;
        const structured = await this.buildUiPayload({
          swarmId: reqSwarmId,
          traceWorker:
            typeof args.traceWorker === "string" ? args.traceWorker : undefined,
          refreshModels:
            typeof args.refreshModels === "boolean" ? args.refreshModels : false,
        });
        json(200, { ok: true, text: "ok", structured });
        return;
      }

      if (tool === "app_post_message") {
        const reqSwarmId = typeof args.swarmId === "string" ? args.swarmId : undefined;
        this.postMessage({
          swarmId: reqSwarmId,
          author: "human",
          authorKind: "human",
          content: typeof args.content === "string" ? args.content : "",
        });
        const structured = await this.buildUiPayload({ swarmId: reqSwarmId });
        json(200, { ok: true, text: "ok", structured });
        return;
      }

      if (tool === "app_add_worker") {
        const reqSwarmId = typeof args.swarmId === "string" ? args.swarmId : undefined;
        await this.addWorker({
          swarmId: reqSwarmId,
          name: typeof args.name === "string" ? args.name : "",
          brief: typeof args.brief === "string" ? args.brief : "",
          role: typeof args.role === "string" ? args.role : undefined,
          model: typeof args.model === "string" ? args.model : undefined,
          imageOverride:
            args.imageOverride === "on" ||
            args.imageOverride === "off" ||
            args.imageOverride === "default"
              ? args.imageOverride
              : undefined,
          thinkingEffort:
            typeof args.thinkingEffort === "string"
              ? args.thinkingEffort
              : undefined,
          fork:
            typeof args.fork === "string" && args.fork.trim()
              ? args.fork.trim()
              : undefined,
          contextFiles: Array.isArray(args.contextFiles)
            ? args.contextFiles.filter((f): f is string => typeof f === "string")
            : undefined,
          workspace:
            args.workspace === "inherit" ||
            args.workspace === "share" ||
            args.workspace === "branch"
              ? args.workspace
              : undefined,
          workspaceRoot:
            typeof args.workspaceRoot === "string" ? args.workspaceRoot : undefined,
          author: "human",
        });
        const structured = await this.buildUiPayload({ swarmId: reqSwarmId });
        json(200, { ok: true, text: "ok", structured });
        return;
      }

      if (tool === "app_worker_action") {
        const swarmId = typeof args.swarmId === "string" ? args.swarmId : undefined;
        const workerName =
          typeof args.workerName === "string" ? args.workerName : undefined;
        const model = typeof args.model === "string" ? args.model : undefined;
        const act = typeof args.action === "string" ? args.action : "";
        let responseSwarmId = swarmId;
        switch (act) {
          case "interrupt":
            if (workerName) this.interruptWorker(workerName, swarmId);
            else this.interruptAllWorkers(swarmId);
            break;
          case "kill":
            if (workerName) await this.killWorker(workerName, swarmId);
            break;
          case "switch_model":
            if (workerName && model) {
              await this.switchWorkerModel(workerName, model, swarmId);
            }
            break;
          case "update_options":
            if (workerName) {
              await this.updateWorkerOptions(
                workerName,
                {
                  imageOverride:
                    args.imageOverride === "on" ||
                    args.imageOverride === "off" ||
                    args.imageOverride === "default"
                      ? args.imageOverride
                      : undefined,
                  thinkingEffort:
                    typeof args.thinkingEffort === "string"
                      ? args.thinkingEffort
                      : undefined,
                },
                swarmId,
              );
            }
            break;
          case "merge":
            if (workerName) await this.mergeWorker(workerName, swarmId);
            break;
          case "wake":
            if (workerName) {
              this.wakeWorkerManually(
                workerName,
                typeof args.value === "string" ? args.value : undefined,
                swarmId,
              );
            }
            break;
          case "switch_swarm":
            if (typeof args.value === "string") {
              const sw = this.switchOrCreateSwarm({ swarmId: args.value });
              responseSwarmId = sw.id;
            }
            break;
          case "new_swarm": {
            const created = this.switchOrCreateSwarm({
              createNew: true,
              title: typeof args.value === "string" ? args.value : undefined,
            });
            responseSwarmId = created.id;
            break;
          }
          case "set_max_auto_wakes":
            if (typeof args.value === "number") {
              this.setMaxAutoWakes(args.value, swarmId);
            }
            break;
          case "set_title":
            if (typeof args.value === "string") {
              this.setTitle(args.value, swarmId);
            }
            break;
          case "set_workspace_root":
            if (typeof args.value === "string" && args.value.trim()) {
              this.setWorkspaceRoot(args.value.trim(), swarmId);
            }
            break;
        }
        const structured = await this.buildUiPayload({ swarmId: responseSwarmId });
        json(200, { ok: true, text: "ok", structured });
        return;
      }

      if (tool === "app_set_model_policy") {
        const mode =
          args.mode === "auto" || args.mode === "custom" ? args.mode : undefined;
        const roles =
          args.roles && typeof args.roles === "object"
            ? (args.roles as Partial<Record<string, string>>)
            : undefined;
        this.updateModelPolicy({ mode, roles });
        const structured = await this.buildUiPayload();
        json(200, { ok: true, text: "ok", structured });
        return;
      }

      json(400, { ok: false, error: `未知管理工具: ${tool}` });
      return;
    }

    const swarmId = typeof body.swarmId === "string" ? body.swarmId : this.activeSwarm.id;
    const workerName = typeof body.workerName === "string" ? body.workerName : "";
    const swarm = this.getSwarmById(swarmId);

    if (!swarm) {
      json(404, { ok: false, error: `蜂群 "${swarmId}" 不存在` });
      return;
    }

    if (req.url === "/internal/board/read") {
      const limit = typeof body.limit === "number" ? Math.max(1, Math.min(100, body.limit)) : 30;
      const sinceSeq = typeof body.sinceSeq === "number" ? body.sinceSeq : 0;
      const worker = swarm.workers[workerName];
      const filtered = swarm.messages.filter((m) => m.seq > sinceSeq);
      const sliced = filtered.slice(-limit);
      if (worker && sliced.length > 0) {
        worker.lastReadSeq = Math.max(worker.lastReadSeq, sliced[sliced.length - 1].seq);
        syncNativeSwarmView(swarm);
        saveSwarmState(swarm);
      }
      const formatted =
        sliced.length === 0
          ? "当前看板暂无新消息。"
          : sliced
              .map(
                (m) =>
                  `[#${m.seq} ${new Date(m.ts).toLocaleTimeString("zh-CN", { hour12: false })}] ${m.author}${m.authorModel ? ` (${m.authorModel})` : ""}: ${m.content}`,
              )
              .join("\n\n");
      json(200, { ok: true, text: formatted });
      return;
    }

    if (req.url === "/internal/closeout/review") {
      const token = this.reviewRunTokens.get(swarm.id + ":" + workerName);
      if (!token || body.reviewToken !== token) {
        json(403, { ok: false, error: "Review must come from the assigned running worker's bridge." });
        return;
      }
      try {
        const {id,receipt}=recordCloseoutReview(swarm,workerName,body.review);
        this.appendMessage(swarm,{
          author:workerName,authorKind:"worker",autoWake:false,
          content:"[review] " + id + ": " + (receipt.pass ? "pass" : "fail") + " | " + receipt.evidence,
        });
        saveSwarmState(swarm);
        json(200,{ok:true,text:"Review recorded: "+id});
      } catch(e) {
        json(400,{ok:false,error:e instanceof Error ? e.message : String(e)});
      }
      return;
    }

    if (req.url === "/internal/board/post") {
      const content = typeof body.content === "string" ? body.content : "";
      const worker = swarm.workers[workerName];
      const posted = this.postMessage({
        swarmId: swarm.id,
        author: workerName || "unknown",
        authorKind: "worker",
        authorModel: worker?.model,
        content,
      });
      const wakeSummary =
        posted.woken.length > 0
          ? `；已自动唤醒: ${posted.woken.map((n) => `@${n}`).join(", ")}`
          : "";
      const extra = posted.skippedReason ? `\n提示: ${posted.skippedReason}` : "";
      json(200, {
        ok: true,
        text: `已发布到看板 (#${posted.message.seq})${wakeSummary}${extra}`,
      });
      return;
    }

    if (req.url === "/internal/team/status") {
      const workers = Object.values(swarm.workers).filter((w) => w.status !== "killed");
      const lines = [
        `蜂群「${swarm.title}」(ID: ${swarm.id})，主工作区: ${swarm.workspaceRoot}`,
        `自动互@计数: ${swarm.autoWakeCount}/${swarm.maxAutoWakes}`,
        "",
        "成员列表:",
        ...workers.map(
          (w) =>
            `- @${w.name} | 模型: ${w.model} | 状态: ${w.status} | 模式: ${w.workspaceMode}${w.branchName ? ` (${w.branchName})` : ""} | 活动: ${w.currentActivity}`,
        ),
      ];
      json(200, { ok: true, text: lines.join("\n") });
      return;
    }

    if (req.url === "/internal/team/spawn") {
      const name = typeof body.name === "string" ? body.name : "";
      const brief = typeof body.brief === "string" ? body.brief : "";
      const model = typeof body.model === "string" ? body.model : undefined;
      const workspace =
        body.workspace === "inherit" ||
        body.workspace === "share" ||
        body.workspace === "branch"
          ? body.workspace
          : undefined;

      const created = await this.addWorker({
        swarmId: swarm.id,
        name,
        brief,
        model,
        workspace,
        author: workerName || "coordinator",
      });
      json(200, {
        ok: true,
        text: `已招募新成员 @${created.name}（模型：${created.model}，工作区：${created.workspaceMode}），已向其派发任务。`,
      });
      return;
    }

    json(404, { ok: false, error: `未知接口: ${req.url}` });
  }
}
