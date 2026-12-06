import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { resolveAppDataDir } from "./native-ui-sync.js";
import type { SwarmState } from "./types.js";

const CONV_ID_RE = /^[0-9a-f-]{8,}$/i;

function truncateText(text: string, maxLen: number): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}…`;
}

function stripUserRequestTags(raw: string): string {
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (match && match[1]) {
    return match[1].trim();
  }
  return raw.replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, "").trim();
}

/**
 * 从当前 Antigravity 会话的 transcript.jsonl 提取高信号上下文（用于 fork="coordinator"）。
 */
export function buildCoordinatorForkContext(
  conversationId?: string,
  maxChars = 4200,
): string {
  if (!conversationId || !CONV_ID_RE.test(conversationId)) {
    return "";
  }
  const transcriptPath = join(
    resolveAppDataDir(),
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  if (!existsSync(transcriptPath)) {
    return "";
  }

  let raw = "";
  try {
    raw = readFileSync(transcriptPath, "utf8");
  } catch {
    return "";
  }
  if (!raw.trim()) return "";

  const lines = raw.split(/\r?\n/).filter(Boolean);
  const items: string[] = [];

  // 从后向前扫描高信号 USER_INPUT 与 PLANNER_RESPONSE（跳过冗长 tool result GENERIC 行）
  for (let i = lines.length - 1; i >= 0 && items.length < 14; i -= 1) {
    try {
      const entry = JSON.parse(lines[i]) as {
        type?: string;
        content?: string;
      };
      if (entry.type === "USER_INPUT" && typeof entry.content === "string") {
        const cleaned = stripUserRequestTags(entry.content);
        if (cleaned && cleaned !== "继续" && cleaned !== "/compact") {
          items.unshift(`[用户] ${truncateText(cleaned, 380)}`);
        }
      } else if (
        entry.type === "PLANNER_RESPONSE" &&
        typeof entry.content === "string" &&
        entry.content.trim()
      ) {
        items.unshift(`[总控结论] ${truncateText(entry.content, 380)}`);
      }
    } catch {
      // 忽略单行解析异常
    }
  }

  if (items.length === 0) return "";
  const body = truncateText(items.join("\n\n"), maxChars);
  return `【来自主对话 coordinator 的继承上下文】\n${body}`;
}

/**
 * 从现有蜂群中指定 Worker 抽取交接上下文（用于 fork="<worker>"）。
 */
export function buildWorkerForkContext(
  swarm: SwarmState,
  sourceWorkerName: string,
  maxChars = 3600,
): string {
  const source = swarm.workers[sourceWorkerName.trim().toLowerCase()];
  if (!source) return "";

  const parts: string[] = [
    `交接来源: @${source.name}（角色: ${source.role} · 模型: ${source.model} · 工作目录: ${source.workspaceDir}）`,
    `原任务简报: ${truncateText(source.brief, 500)}`,
  ];

  const ownMsgs = swarm.messages
    .filter((m) => m.author === source.name)
    .slice(-6);
  if (ownMsgs.length > 0) {
    parts.push(
      "近期看板发言:\n" +
        ownMsgs
          .map((m) => `- [#${m.seq}] ${truncateText(m.content, 320)}`)
          .join("\n"),
    );
  }

  const traces = source.liveTrace.slice(-8);
  if (traces.length > 0) {
    parts.push(
      "近期执行轨迹:\n" +
        traces
          .map((t) => `- [${t.kind}] ${truncateText(t.summary, 180)}`)
          .join("\n"),
    );
  }

  return `【来自 @${source.name} 的继承上下文】\n${truncateText(parts.join("\n\n"), maxChars)}`;
}

/**
 * 自动继承工作区 AGENTS.md / CLAUDE.md 及显式传入的 contextFiles。
 */
export function buildWorkspaceRulesContext(
  workspaceDir: string,
  contextFiles?: string[],
  maxChars = 3600,
): string {
  const candidates: Array<{ label: string; absPath: string }> = [
    { label: "AGENTS.md", absPath: join(workspaceDir, "AGENTS.md") },
    { label: "CLAUDE.md", absPath: join(workspaceDir, "CLAUDE.md") },
  ];

  const seenPaths = new Set<string>();
  for (const extra of contextFiles ?? []) {
    const trimmed = extra.trim();
    if (!trimmed) continue;
    const abs = isAbsolute(trimmed)
      ? resolve(trimmed)
      : resolve(workspaceDir, trimmed);
    candidates.push({ label: trimmed, absPath: abs });
  }

  const chunks: string[] = [];
  for (const cand of candidates) {
    const norm = cand.absPath.toLowerCase();
    if (seenPaths.has(norm)) continue;
    seenPaths.add(norm);
    if (!existsSync(cand.absPath)) continue;
    try {
      const content = readFileSync(cand.absPath, "utf8").trim();
      if (!content) continue;
      chunks.push(`### ${cand.label}\n${truncateText(content, 1600)}`);
    } catch {
      // 忽略无权或读取失败的文件
    }
  }

  if (chunks.length === 0) return "";
  return `【项目规范与参考文档】\n${truncateText(chunks.join("\n\n"), maxChars)}`;
}
