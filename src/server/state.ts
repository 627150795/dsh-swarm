import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  ACTIVE_POINTER_PATH,
  MODEL_POLICY_PATH,
  SWARMS_DIR,
} from "./paths.js";
import type {
  ModelPolicy,
  ModelPolicyMode,
  RolePresetKey,
  SwarmState,
  SwarmSummary,
} from "./types.js";

export const ROLE_PRESET_KEYS: readonly RolePresetKey[] = [
  "architect",
  "coder",
  "reviewer",
  "tester",
  "researcher",
  "default",
];

export function createDefaultModelPolicy(): ModelPolicy {
  return {
    mode: "auto",
    roles: {
      architect: "auto",
      coder: "auto",
      reviewer: "auto",
      tester: "auto",
      researcher: "auto",
      default: "auto",
    },
    updatedAt: Date.now(),
  };
}

export function loadModelPolicy(): ModelPolicy {
  const base = createDefaultModelPolicy();
  if (!existsSync(MODEL_POLICY_PATH)) return base;
  try {
    const raw = readFileSync(MODEL_POLICY_PATH, "utf8");
    const parsed = JSON.parse(raw) as {
      mode?: unknown;
      roles?: Record<string, unknown>;
      updatedAt?: unknown;
    };
    const mode: ModelPolicyMode = parsed.mode === "custom" ? "custom" : "auto";
    for (const key of ROLE_PRESET_KEYS) {
      const val = parsed.roles?.[key];
      if (typeof val === "string" && val.trim()) {
        base.roles[key] = val.trim();
      }
    }
    base.mode = mode;
    if (typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)) {
      base.updatedAt = parsed.updatedAt;
    }
    return base;
  } catch {
    return base;
  }
}

export function saveModelPolicy(policy: ModelPolicy): void {
  ensureDirs();
  policy.updatedAt = Date.now();
  atomicWriteJson(MODEL_POLICY_PATH, policy);
}

function ensureDirs(): void {
  mkdirSync(SWARMS_DIR, { recursive: true });
}

function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  renameSync(tmpPath, filePath);
}

export function getSwarmFilePath(swarmId: string): string {
  return join(SWARMS_DIR, `${swarmId}.json`);
}

export function createNewSwarmState(options: {
  id: string;
  title?: string;
  workspaceRoot: string;
  maxAutoWakes?: number;
}): SwarmState {
  const now = Date.now();
  return {
    id: options.id,
    title: options.title?.trim() || "DSH 蜂群协作",
    workspaceRoot: resolve(options.workspaceRoot),
    createdAt: now,
    updatedAt: now,
    maxAutoWakes: options.maxAutoWakes ?? 20,
    autoWakeCount: 0,
    nextSeq: 1,
    workers: {},
    messages: [],
  };
}

export function saveSwarmState(state: SwarmState): void {
  ensureDirs();
  state.updatedAt = Date.now();
  atomicWriteJson(getSwarmFilePath(state.id), state);
  atomicWriteJson(ACTIVE_POINTER_PATH, { activeSwarmId: state.id });
}

export function loadSwarmState(swarmId: string): SwarmState | null {
  const filePath = getSwarmFilePath(swarmId);
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as SwarmState;
    // 进程重启后遗留的 working 态统一恢复为 stopped，等待再次唤醒
    for (const worker of Object.values(parsed.workers ?? {})) {
      if (worker.status === "working") {
        worker.status = "stopped";
        worker.currentActivity = "上次会话已中断，等待再次唤醒";
      }
    }
    return parsed;
  } catch {
    return null;
  }
}

export function loadActiveSwarmId(): string | null {
  if (!existsSync(ACTIVE_POINTER_PATH)) return null;
  try {
    const raw = readFileSync(ACTIVE_POINTER_PATH, "utf8");
    const parsed = JSON.parse(raw) as { activeSwarmId?: string };
    return typeof parsed.activeSwarmId === "string" ? parsed.activeSwarmId : null;
  } catch {
    return null;
  }
}

export function setActiveSwarmId(swarmId: string): void {
  ensureDirs();
  atomicWriteJson(ACTIVE_POINTER_PATH, { activeSwarmId: swarmId });
}

export function listSwarmSummaries(): SwarmSummary[] {
  ensureDirs();
  const files = readdirSync(SWARMS_DIR).filter((f) => f.endsWith(".json"));
  const list: SwarmSummary[] = [];
  for (const file of files) {
    try {
      const raw = readFileSync(join(SWARMS_DIR, file), "utf8");
      const parsed = JSON.parse(raw) as SwarmState;
      const workers = Object.values(parsed.workers ?? {}).filter(
        (w) => w.status !== "killed",
      );
      list.push({
        id: parsed.id,
        title: parsed.title,
        workspaceRoot: parsed.workspaceRoot,
        workerCount: workers.length,
        workingCount: workers.filter((w) => w.status === "working").length,
        messageCount: parsed.messages?.length ?? 0,
        updatedAt: parsed.updatedAt ?? parsed.createdAt,
      });
    } catch {
      // ignore corrupted file
    }
  }
  list.sort((a, b) => b.updatedAt - a.updatedAt);
  return list;
}
