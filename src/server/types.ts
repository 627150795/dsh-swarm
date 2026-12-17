import type { CloseoutGate } from "./closeout-gate.js";

export type WorkspaceMode = "inherit" | "share" | "branch";

export type WorkerStatus = "waiting" | "working" | "stopped" | "error" | "killed";

export interface DshModelInfo {
  id: string;
  modelId?: string;
  name: string;
  provider: string;
  enabled: boolean;
  creditMultiplier?: number;
  contextWindow?: number;
  contextBudget?: number;
  maxTokens?: number;
  descriptionZh?: string;
  descriptionEn?: string;
  supportsImages?: boolean;
  imageEnabled?: boolean;
  defaultThinkingEffort?: string;
  supportsToolCall?: boolean;
  badges?: string[];
}

export interface DshCatalog {
  dshBinPath: string;
  dshHome: string;
  defaultProvider: string;
  defaultModel: string;
  models: DshModelInfo[];
  rawWorkbuddyConfig?: Record<string, unknown>;
  desktopPluginConfigs?: Record<string, Record<string, unknown>>;
  conflictingTeamPluginIds?: string[];
  refreshedAt: number;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number;
}

export interface TraceEntry {
  id: string;
  ts: number;
  kind: "session" | "status" | "thinking" | "text" | "tool_call" | "tool_result" | "final" | "error" | "system";
  summary: string;
  detail?: string;
}

export interface WorkspaceFileChange {
  status: string;
  path: string;
  uri: string;
}

export type WorkerImageOverride = "default" | "on" | "off";

export interface WorkerState {
  name: string;
  role: string;
  brief: string;
  provider: string;
  model: string;
  imageOverride?: WorkerImageOverride;
  thinkingEffort?: string;
  forkFrom?: string;
  contextFiles?: string[];
  inheritedContext?: string;
  workspaceMode: WorkspaceMode;
  workspaceDir: string;
  branchName?: string;
  worktreePath?: string;
  status: WorkerStatus;
  sessionId?: string;
  lastError?: string;
  currentActivity: string;
  createdAt: number;
  updatedAt: number;
  lastReadSeq: number;
  pendingWakePrompt?: string;
  usage: TokenUsage;
  liveTrace: TraceEntry[];
  nativeConvId?: string;
  nativeStepIndex?: number;
}

export interface SwarmPlan {
  goal: {
    title: string;
    line: string;
  };
  tasks: Record<string, string>;
  threads: Array<{
    id: string;
    title: string;
    goal: string;
    tasks: string[];
  }>;
}

export interface BoardMessage {
  seq: number;
  id: string;
  ts: number;
  author: string;
  authorKind: "coordinator" | "worker" | "human" | "system";
  authorModel?: string;
  content: string;
  mentions: string[];
  syntheticCloseout?: boolean;
}

export interface SwarmState {
  id: string;
  title: string;
  workspaceRoot: string;
  conversationId?: string;
  lastSyncedBoardSeq?: number;
  plan?: SwarmPlan;
  closeout?: CloseoutGate;
  closeoutStop?: { reason: string; at: number };
  createdAt: number;
  updatedAt: number;
  maxAutoWakes: number;
  autoWakeCount: number;
  nextSeq: number;
  workers: Record<string, WorkerState>;
  messages: BoardMessage[];
}

export interface SwarmSummary {
  id: string;
  title: string;
  workspaceRoot: string;
  conversationId?: string;
  workerCount: number;
  workingCount: number;
  messageCount: number;
  updatedAt: number;
}

export type ModelPolicyMode = "auto" | "custom";

export type RolePresetKey =
  | "architect"
  | "coder"
  | "reviewer"
  | "tester"
  | "researcher"
  | "default";

export interface ModelPolicy {
  mode: ModelPolicyMode;
  roles: Record<RolePresetKey, string>;
  updatedAt: number;
}
