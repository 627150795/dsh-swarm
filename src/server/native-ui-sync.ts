import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { SwarmPlan, SwarmState, WorkerState } from "./types.js";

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

  // 1. 写入 members.json（所有业务成员 role 固定为 "worker" 以便官方 UI 纳入计数与拓扑图）
  const members: Record<string, unknown> = {
    coordinator: {
      conversation_id: convId,
      model: "coordinator",
      role: "coordinator",
      wake_mode: "mentions",
      last_read_seq: headSeq,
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
      last_read_seq: worker.lastReadSeq ?? 0,
      killed: worker.status === "killed",
    };
  }

  atomicWriteText(
    join(swarmDir, "members.json"),
    JSON.stringify({ title: swarm.title, members }, null, 2),
  );

  // 2. 写入 plan.json（点亮官方 Overview 标签页）
  const planObj = swarm.plan ?? buildDefaultPlan(swarm);
  atomicWriteText(join(swarmDir, "plan.json"), JSON.stringify(planObj, null, 2));

  // 3. 追加写入 board.jsonl（严格只追加新行以兼容官方 readBoardCached 的 inode/offset 缓存）
  const boardPath = join(swarmDir, "board.jsonl");
  if (forceFullBoard) {
    const allLines = swarm.messages
      .map((m) =>
        JSON.stringify({
          seq: m.seq,
          agent: m.author === "human" ? "coordinator" : m.author,
          text: m.content,
          time: formatLocalTime(m.ts),
        }),
      )
      .join("\n");
    writeFileSync(boardPath, allLines ? `${allLines}\n` : "", "utf8");
    return;
  }

  const lastSeq = swarm.lastSyncedBoardSeq ?? 0;
  const fresh = swarm.messages.filter((m) => m.seq > lastSeq);
  if (fresh.length > 0 || !existsSync(boardPath)) {
    const lines = fresh
      .map((m) =>
        JSON.stringify({
          seq: m.seq,
          agent: m.author === "human" ? "coordinator" : m.author,
          text: m.content,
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
}
