import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { BoardMessage, SwarmPlan, SwarmState, WorkerState } from "./types.js";

const CONV_ID_RE = /^[0-9a-f-]{8,}$/i;

export function resolveAppDataDir(): string {
  const override = process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR?.trim();
  if (override) {
    return resolve(override);
  }
  return resolve(join(homedir(), ".gemini", "antigravity"));
}

export function deterministicWorkerUuid(swarmId: string, workerName: string): string {
  const hex = createHash("sha256")
    .update(`${swarmId}:${workerName}`)
    .digest("hex");
  // 生成符合 UUID v4 形态的十六进制 ID，满足 /^[0-9a-f-]{8,}$/i
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

export function formatLocalTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function atomicWriteText(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, filePath);
}

function isValidConvId(convId?: string): convId is string {
  return typeof convId === "string" && CONV_ID_RE.test(convId.trim());
}

function buildDefaultPlan(swarm: SwarmState): SwarmPlan {
  const activeWorkers = Object.values(swarm.workers).filter(
    (w) => w.status !== "killed",
  );
  const tasks: Record<string, string> = {};
  for (const w of activeWorkers) {
    const briefLine = w.role && w.role !== w.name ? w.role : w.brief.split(/\r?\n/)[0].slice(0, 48);
    tasks[w.name] = `${briefLine} (${w.model})`;
  }
  return {
    goal: {
      title: swarm.title.slice(0, 64),
      line: `工作区: ${swarm.workspaceRoot} · 由 DSH 多模型驱动`,
    },
    tasks,
    threads:
      activeWorkers.length > 0
        ? [
            {
              id: "t-dsh-swarm",
              title: swarm.title.slice(0, 48),
              goal: "DSH 异构模型协作任务流",
              tasks: activeWorkers.map((w) => w.name),
            },
          ]
        : [],
  };
}

function buildEffectivePlan(swarm: SwarmState): SwarmPlan {
  if (!swarm.plan) {
    return buildDefaultPlan(swarm);
  }
  const activeWorkers = Object.values(swarm.workers).filter(
    (w) => w.status !== "killed",
  );
  const tasks: Record<string, string> = { ...(swarm.plan.tasks ?? {}) };
  const threads = (swarm.plan.threads ?? []).map((t) => ({
    ...t,
    tasks: [...(t.tasks ?? [])],
  }));

  const coveredWorkers = new Set<string>();
  for (const [k, v] of Object.entries(tasks)) {
    coveredWorkers.add(k);
    if (typeof v === "string" && swarm.workers[v]) {
      coveredWorkers.add(v);
    }
  }
  for (const t of threads) {
    for (const item of t.tasks) {
      coveredWorkers.add(item);
    }
  }

  const missing = activeWorkers.filter((w) => !coveredWorkers.has(w.name));
  if (missing.length > 0) {
    for (const w of missing) {
      const briefLine =
        w.role && w.role !== w.name
          ? w.role
          : w.brief.split(/\r?\n/)[0].slice(0, 48);
      tasks[w.name] = `${briefLine} (${w.model})`;
    }
    threads.push({
      id: "t-extra-workers",
      title: "追加协同任务",
      goal: "动态招募成员交付项",
      tasks: missing.map((w) => w.name),
    });
  }

  return {
    goal: swarm.plan.goal,
    tasks,
    threads,
  };
}

const SHOT_LINE_RE =
  /^\s*(?:[-*]\s*)?(?:screenshot|截图)\s*[:：]\s*`?([^`|]+?\.(?:png|jpe?g|webp))`?\s*(?:\|\s*(.+?))?\s*$/i;
const MAX_SHOT_BYTES = 8 * 1024 * 1024;

function rewriteBoardMessageScreenshots(
  swarm: SwarmState,
  m: BoardMessage,
  appData: string,
): string {
  if (m.authorKind !== "worker") {
    return m.content;
  }
  const worker = swarm.workers[m.author];
  if (!worker) return m.content;
  if (!worker.nativeConvId) {
    worker.nativeConvId = deterministicWorkerUuid(swarm.id, worker.name);
  }

  const lines = m.content.split(/\r?\n/);
  let changed = false;
  const outLines = lines.map((line) => {
    const match = SHOT_LINE_RE.exec(line);
    if (!match) return line;
    const rawPath = match[1].trim();
    const caption = match[2]?.trim() ?? "";
    const absPath = isAbsolute(rawPath)
      ? resolve(rawPath)
      : resolve(worker.workspaceDir || swarm.workspaceRoot, rawPath);
    if (!existsSync(absPath)) return line;

    try {
      const st = statSync(absPath);
      if (!st.isFile() || st.size > MAX_SHOT_BYTES) return line;
      const safeName = basename(absPath).replace(/[^a-zA-Z0-9._-]/g, "_");
      const targetDir = join(
        appData,
        "brain",
        worker.nativeConvId!,
        "screenshots",
      );
      mkdirSync(targetDir, { recursive: true });
      const targetFile = join(targetDir, `seq-${m.seq}-${safeName}`);
      if (!existsSync(targetFile)) {
        copyFileSync(absPath, targetFile);
      }
      changed = true;
      const normPath = targetFile.replace(/\\/g, "/");
      return `Screenshot: ${normPath}${caption ? ` | ${caption.slice(0, 80)}` : ""}`;
    } catch {
      return line;
    }
  });

  return changed ? outLines.join("\n") : m.content;
}

export function syncNativeSwarmView(
  swarm: SwarmState,
  targetConvId?: string,
  forceFullBoard = false,
): void {
  const convId = (targetConvId ?? swarm.conversationId)?.trim();
  if (!isValidConvId(convId)) return;

  const appData = resolveAppDataDir();
  const swarmDir = join(appData, "brain", convId, ".system_generated", "swarm");
  mkdirSync(swarmDir, { recursive: true });

  const headSeq = swarm.messages.length > 0 ? swarm.messages[swarm.messages.length - 1].seq : 0;

  // 1. 先写入/追加 board.jsonl（严格只追加新行以兼容官方 readBoardCached 的 inode/offset 缓存，避免先写 members.json 产生竞态）
  const boardPath = join(swarmDir, "board.jsonl");
  if (forceFullBoard) {
    const allLines = swarm.messages
      .map((m) =>
        JSON.stringify({
          seq: m.seq,
          agent: m.author === "human" ? "coordinator" : m.author,
          text: rewriteBoardMessageScreenshots(swarm, m, appData),
          time: formatLocalTime(m.ts),
        }),
      )
      .join("\n");
    writeFileSync(boardPath, allLines ? `${allLines}\n` : "", "utf8");
    swarm.lastSyncedBoardSeq = headSeq;
  } else {
    const lastSeq = swarm.lastSyncedBoardSeq ?? 0;
    const fresh = swarm.messages.filter((m) => m.seq > lastSeq);
    if (fresh.length > 0 || !existsSync(boardPath)) {
      const lines = fresh
        .map((m) =>
          JSON.stringify({
            seq: m.seq,
            agent: m.author === "human" ? "coordinator" : m.author,
            text: rewriteBoardMessageScreenshots(swarm, m, appData),
            time: formatLocalTime(m.ts),
          }),
        )
        .join("\n");
      if (lines) {
        appendFileSync(boardPath, `${lines}\n`, "utf8");
      } else if (!existsSync(boardPath)) {
        writeFileSync(boardPath, "", "utf8");
      }
      if (fresh.length > 0) {
        swarm.lastSyncedBoardSeq = fresh[fresh.length - 1].seq;
      }
    }
  }

  // 2. 写入 plan.json（点亮官方 Overview 标签页并自动补齐动态新增成员）
  const planObj = buildEffectivePlan(swarm);
  atomicWriteText(join(swarmDir, "plan.json"), JSON.stringify(planObj, null, 2));

  // 3. 最后原子写入 members.json（coordinator 设为 working 且游标对齐 headSeq，防止官方宿主重复 nudge 唤醒主控）
  const members: Record<string, unknown> = {
    coordinator: {
      conversation_id: convId,
      model: "coordinator",
      role: "coordinator",
      wake_mode: "working",
      wait_since: headSeq,
      last_read_seq: headSeq,
      last_nudged_seq: headSeq,
      last_park_blocked_seq: headSeq,
      killed: false,
    },
  };

  for (const worker of Object.values(swarm.workers)) {
    if (!worker.nativeConvId) {
      worker.nativeConvId = deterministicWorkerUuid(swarm.id, worker.name);
    }
    members[worker.name] = {
      conversation_id: worker.nativeConvId,
      model: worker.model,
      role: "worker",
      wake_mode: "mentions",
      wait_since: headSeq,
      last_read_seq: worker.lastReadSeq ?? 0,
      last_nudged_seq: headSeq,
      last_park_blocked_seq: 0,
      killed: worker.status === "killed",
    };
  }

  atomicWriteText(
    join(swarmDir, "members.json"),
    JSON.stringify({ title: swarm.title, members }, null, 2),
  );
}

function appendTranscriptRecord(
  worker: WorkerState,
  swarmId: string,
  record: Record<string, unknown>,
): void {
  if (!worker.nativeConvId) {
    worker.nativeConvId = deterministicWorkerUuid(swarmId, worker.name);
  }
  const appData = resolveAppDataDir();
  const transcriptFile = join(
    appData,
    "brain",
    worker.nativeConvId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  mkdirSync(dirname(transcriptFile), { recursive: true });
  const idx = worker.nativeStepIndex ?? 0;
  worker.nativeStepIndex = idx + 1;
  appendFileSync(
    transcriptFile,
    `${JSON.stringify({ step_index: idx, ...record })}\n`,
    "utf8",
  );
}

export function emitNativeWorkerStart(swarm: SwarmState, worker: WorkerState): void {
  if (!isValidConvId(swarm.conversationId)) return;
  appendTranscriptRecord(worker, swarm.id, {
    type: "USER_INPUT",
    status: "DONE",
  });
  appendTranscriptRecord(worker, swarm.id, {
    type: "PLANNER_RESPONSE",
    status: "DONE",
    thinking: `**Running on ${worker.model}**`,
    tool_calls: [
      {
        name: "dsh_agent",
        args: {
          toolSummary: JSON.stringify(`Starting ${worker.model}`),
        },
      },
    ],
  });
}

export function emitNativeWorkerActivity(
  swarm: SwarmState,
  worker: WorkerState,
  opts: { toolName?: string; summary: string; thinkingHeading?: string },
): void {
  if (!isValidConvId(swarm.conversationId)) return;
  const toolName = opts.toolName || "dsh_step";
  appendTranscriptRecord(worker, swarm.id, {
    type: "PLANNER_RESPONSE",
    status: "DONE",
    ...(opts.thinkingHeading ? { thinking: `**${opts.thinkingHeading}**` } : {}),
    tool_calls: [
      {
        name: toolName,
        args: {
          toolSummary: JSON.stringify(opts.summary.slice(0, 96)),
        },
      },
    ],
  });
}

export function emitNativeWorkerWaiting(swarm: SwarmState, worker: WorkerState): void {
  if (!isValidConvId(swarm.conversationId)) return;
  appendTranscriptRecord(worker, swarm.id, {
    type: "PLANNER_RESPONSE",
    status: "DONE",
    tool_calls: [{ name: "swarm_wait", args: {} }],
  });
  appendTranscriptRecord(worker, swarm.id, {
    type: "GENERIC",
    status: "DONE",
  });
}

export function emitNativeWorkerError(
  swarm: SwarmState,
  worker: WorkerState,
  errMsg: string,
): void {
  if (!isValidConvId(swarm.conversationId)) return;
  appendTranscriptRecord(worker, swarm.id, {
    type: "ERROR_MESSAGE",
    status: "ERROR",
    error: errMsg.slice(0, 240),
  });
  // 紧跟写入待命/结束帧，防止出错成员在官方 Swarm 面板永久卡在 Working 状态
  appendTranscriptRecord(worker, swarm.id, {
    type: "PLANNER_RESPONSE",
    status: "DONE",
    tool_calls: [{ name: "swarm_wait", args: {} }],
  });
  appendTranscriptRecord(worker, swarm.id, {
    type: "GENERIC",
    status: "DONE",
  });
}
