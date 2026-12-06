import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

interface ModelInfo {
  id: string;
  modelId?: string;
  name: string;
  provider: string;
  enabled: boolean;
  creditMultiplier?: number;
  contextWindow?: number;
  contextBudget?: number;
  supportsImages?: boolean;
  imageEnabled?: boolean;
  defaultThinkingEffort?: string;
  badges?: string[];
}

interface WorkspaceChange {
  status: string;
  path: string;
  uri: string;
}

interface TraceEntry {
  id: string;
  ts: number;
  kind: string;
  summary: string;
  detail?: string;
}

interface WorkerView {
  name: string;
  role: string;
  brief: string;
  provider: string;
  model: string;
  imageOverride?: "default" | "on" | "off";
  thinkingEffort?: string;
  workspaceMode: string;
  workspaceDir: string;
  branchName?: string;
  status: "waiting" | "working" | "stopped" | "error" | "killed";
  sessionId?: string;
  lastError?: string;
  currentActivity: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  changes: WorkspaceChange[];
  liveTrace: TraceEntry[];
}

interface BoardMessage {
  seq: number;
  id: string;
  ts: number;
  author: string;
  authorKind: "coordinator" | "worker" | "human" | "system";
  authorModel?: string;
  content: string;
  mentions: string[];
}

interface SwarmSummary {
  id: string;
  title: string;
  workerCount: number;
  workingCount: number;
}

interface ModelPolicyView {
  mode: "auto" | "custom";
  roles: Record<string, string>;
  updatedAt: number;
}

interface UiPayload {
  swarm: {
    id: string;
    title: string;
    workspaceRoot: string;
    maxAutoWakes: number;
    autoWakeCount: number;
    nextSeq: number;
  };
  workers: WorkerView[];
  messages: BoardMessage[];
  swarms: SwarmSummary[];
  catalog: {
    defaultProvider: string;
    defaultModel: string;
    models: ModelInfo[];
  };
  modelPolicy?: ModelPolicyView;
}

const ROLE_PRESETS: Array<{ key: string; title: string; desc: string }> = [
  { key: "architect", title: "架构规划 (architect)", desc: "方案拆分、接口设计、技术决策类角色" },
  { key: "coder", title: "核心开发 (coder)", desc: "功能实现、前端/后端编码、Bug 修复类角色" },
  { key: "reviewer", title: "代码审查 (reviewer)", desc: "交叉 Review、边界漏洞审计、验收把关类角色" },
  { key: "tester", title: "测试验证 (tester)", desc: "单元测试、集成测试、回归验证类角色" },
  { key: "researcher", title: "调研文档 (researcher)", desc: "代码库检索、资料研读、报告撰写类角色" },
  { key: "default", title: "其他通用 (default)", desc: "未命中以上角色分类时的默认角色槽位" },
];

const app = new App({ name: "DSH 蜂群", version: "0.1.0" }, {});

let currentData: UiPayload | null = null;
let selectedTraceWorker = "";
let activeDrawerWorker = "";
let activeDrawerTab: "chat" | "trace" | "info" = "chat";
let lastBoardSignature = "";
let lastRosterSignature = "";
let lastTraceSignature = "";
let lastPolicySignature = "";
let lastDrawerBodySig = "";
let lastDrawerControlsSig = "";
let pollTimer: number | null = null;
let isPolling = false;

const el = <T extends HTMLElement>(id: string): T =>
  document.getElementById(id) as T;

function showToast(text: string): void {
  const toast = el<HTMLDivElement>("toast");
  toast.textContent = text;
  toast.classList.add("show");
  window.setTimeout(() => toast.classList.remove("show"), 2600);
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatMentions(text: string): string {
  const escaped = escapeHtml(text);
  return escaped.replace(
    /(?<![a-zA-Z0-9._-])(@[a-z0-9][a-z0-9_-]{0,23})/gi,
    '<span class="mention-pill">$1</span>',
  );
}

const BOARD_SHOT_RE =
  /^\s*(?:[-*]\s*)?(?:screenshot|截图)\s*[:：]\s*`?([^`|]+?\.(?:png|jpe?g|webp))`?\s*(?:\|\s*(.+?))?\s*$/i;

function pathToFileUri(rawPath: string, workspaceRoot: string): string {
  const trimmed = rawPath.trim();
  const isWinAbs = /^[a-zA-Z]:[\\/]/.test(trimmed);
  const isPosixAbs = trimmed.startsWith("/");
  let abs = trimmed;
  if (!isWinAbs && !isPosixAbs) {
    const base = workspaceRoot.replace(/[\\/]+$/, "");
    const rel = trimmed.replace(/^[.\\/]+/, "");
    abs = base.includes("\\") ? `${base}\\${rel.replace(/\//g, "\\")}` : `${base}/${rel}`;
  }
  const norm = abs.replace(/\\/g, "/");
  return norm.startsWith("/") ? `file://${norm}` : `file:///${norm}`;
}

function formatBoardMessageBody(text: string, workspaceRoot: string): string {
  const shots: Array<{ uri: string; fileName: string; caption: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    const m = BOARD_SHOT_RE.exec(line);
    if (!m) continue;
    const rawPath = m[1].trim();
    const caption = m[2]?.trim() ?? "";
    const norm = rawPath.replace(/\\/g, "/");
    const fileName = norm.split("/").pop() || rawPath;
    shots.push({
      uri: pathToFileUri(rawPath, workspaceRoot),
      fileName,
      caption,
    });
  }

  const bodyHtml = formatMentions(text);
  if (shots.length === 0) return bodyHtml;
  const chipsHtml = shots
    .map(
      (s) =>
        `<button type="button" class="shot-link" data-open-uri="${escapeHtml(s.uri)}">🖼 截图预览: ${escapeHtml(s.fileName)}${s.caption ? ` — ${escapeHtml(s.caption)}` : ""}</button>`,
    )
    .join("");
  return `${bodyHtml}<div class="shot-links">${chipsHtml}</div>`;
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString("zh-CN", { hour12: false });
  } catch {
    return "";
  }
}

function statusText(status: WorkerView["status"]): string {
  switch (status) {
    case "working":
      return "工作中";
    case "waiting":
      return "待命";
    case "stopped":
      return "已中断";
    case "error":
      return "异常";
    default:
      return status;
  }
}

async function callAppTool(
  name: string,
  args: Record<string, unknown>,
): Promise<UiPayload | null> {
  const res = await app.callServerTool({ name, arguments: args });
  if (res.structuredContent) {
    return res.structuredContent as unknown as UiPayload;
  }
  return null;
}

function resolveWorkerEffectiveCaps(
  w: WorkerView,
  models: ModelInfo[],
): {
  defaultImgText: string;
  effectiveImgOn: boolean;
  defaultThink: string;
  effectiveThink: string;
} {
  const matched = models.find(
    (m) => (m.modelId ?? m.id) === w.model && m.provider === w.provider,
  );
  const defaultImgOn = Boolean(matched?.imageEnabled);
  const defaultImgText = defaultImgOn ? "开" : "关";
  const effectiveImgOn =
    w.imageOverride === "on"
      ? true
      : w.imageOverride === "off"
        ? false
        : defaultImgOn;
  const defaultThink = matched?.defaultThinkingEffort || "模型默认";
  const effectiveThink =
    w.thinkingEffort && w.thinkingEffort !== "default"
      ? w.thinkingEffort
      : defaultThink;
  return { defaultImgText, effectiveImgOn, defaultThink, effectiveThink };
}

function formatModelOptionLabel(m: ModelInfo, includeRawId = true): string {
  const rawId = m.modelId ?? m.id;
  const base = includeRawId ? `${m.name} (${rawId})` : m.name;
  const badgeText = m.badges && m.badges.length > 0 ? ` [${m.badges.join(" / ")}]` : "";
  const tags: string[] = [];
  if (typeof m.creditMultiplier === "number") {
    tags.push(m.creditMultiplier === 0 ? "免费(0x)" : `${m.creditMultiplier}x`);
  }
  if (m.imageEnabled) tags.push("识图");
  else if (m.supportsImages) tags.push("可识图");
  const ctx = m.contextBudget ?? m.contextWindow;
  if (ctx && ctx > 0) {
    tags.push(
      ctx >= 1000000
        ? `${(ctx / 1000000).toFixed(ctx % 1000000 === 0 ? 0 : 1)}M`
        : `${Math.round(ctx / 1000)}K`,
    );
  }
  if (m.defaultThinkingEffort) tags.push(m.defaultThinkingEffort);
  return `${base}${badgeText}${tags.length > 0 ? ` · ${tags.join("/")}` : ""}`;
}

function getProviderGroupMeta(provider: string): { order: number; label: string } {
  if (provider === "workbuddy") {
    return { order: 0, label: "── 国内版 (WorkBuddy CN) ──" };
  }
  if (provider === "workbuddy-global") {
    return { order: 1, label: "── 国际版 (WorkBuddy Global) ──" };
  }
  return { order: 2, label: `── ${provider} ──` };
}

function renderGroupedModelOptions(
  models: ModelInfo[],
  options: {
    isSelected: (m: ModelInfo) => boolean;
    formatLabel?: (m: ModelInfo) => string;
  },
): string {
  const groups = new Map<string, { order: number; label: string; items: ModelInfo[] }>();
  for (const m of models) {
    const key = m.provider || "other";
    let group = groups.get(key);
    if (!group) {
      const meta = getProviderGroupMeta(key);
      group = { order: meta.order, label: meta.label, items: [] };
      groups.set(key, group);
    }
    group.items.push(m);
  }
  const sortedGroups = [...groups.values()].sort(
    (a, b) => a.order - b.order || a.label.localeCompare(b.label),
  );
  const fmt = options.formatLabel ?? ((m: ModelInfo) => formatModelOptionLabel(m));
  return sortedGroups
    .map((g) => {
      const opts = g.items
        .map(
          (m) =>
            `<option value="${escapeHtml(m.id)}" ${options.isSelected(m) ? "selected" : ""}>${escapeHtml(fmt(m))}</option>`,
        )
        .join("");
      return `<optgroup label="${escapeHtml(g.label)}">${opts}</optgroup>`;
    })
    .join("");
}

async function openFileUri(uri: string): Promise<void> {
  try {
    const rawApp = app as unknown as {
      request: (
        req: { method: string; params: Record<string, unknown> },
        schema: unknown,
      ) => Promise<{ isError?: boolean }>;
    };
    await rawApp.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough(),
    );
  } catch {
    showToast("当前视图不支持侧边栏直接打开文件");
  }
}

function openWorkerDrawer(workerName: string): void {
  if (!workerName) return;
  activeDrawerWorker = workerName;
  activeDrawerTab = "chat";
  lastDrawerBodySig = "";
  lastDrawerControlsSig = "";
  const drawer = el<HTMLElement>("worker-drawer");
  drawer.classList.add("open");
  drawer.setAttribute("aria-hidden", "false");
  syncDrawerSubtabs();
  if (currentData) {
    renderWorkerDrawer(currentData);
  }
  const input = el<HTMLTextAreaElement>("drawer-input");
  input.placeholder = `直接给 @${workerName} 发消息（自动 @${workerName}，0 Gemini Token，Ctrl+Enter 发送）`;
  input.focus();
}

function closeWorkerDrawer(): void {
  if (!activeDrawerWorker) return;
  activeDrawerWorker = "";
  lastDrawerBodySig = "";
  lastDrawerControlsSig = "";
  const drawer = el<HTMLElement>("worker-drawer");
  drawer.classList.remove("open");
  drawer.setAttribute("aria-hidden", "true");
}

function syncDrawerSubtabs(): void {
  document.querySelectorAll<HTMLButtonElement>(".drawer-subtab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.drawerTab === activeDrawerTab);
  });
}

function renderAll(data: UiPayload): void {
  currentData = data;

  // 顶部状态徽章
  const workingCount = data.workers.filter((w) => w.status === "working").length;
  const badge = el<HTMLSpanElement>("working-badge");
  badge.textContent =
    workingCount > 0
      ? `执行中 (${workingCount}/${data.workers.length})`
      : `待命中 (${data.workers.length}人)`;

  el<HTMLSpanElement>("workspace-path").textContent =
    `工作区: ${data.swarm.workspaceRoot}`;
  el<HTMLSpanElement>("workspace-path").title = data.swarm.workspaceRoot;
  el<HTMLSpanElement>("wake-counter").textContent =
    `互@: ${data.swarm.autoWakeCount}/${data.swarm.maxAutoWakes}`;

  const policy = data.modelPolicy ?? { mode: "auto", roles: {}, updatedAt: 0 };
  const policyChip = el<HTMLButtonElement>("policy-chip");
  const customCount = ROLE_PRESETS.filter(
    (r) => policy.roles?.[r.key] && policy.roles[r.key] !== "auto",
  ).length;
  policyChip.textContent =
    policy.mode === "custom"
      ? `策略: 自定义 (${customCount}项指定)`
      : "策略: 自动";
  policyChip.classList.toggle("is-custom", policy.mode === "custom");

  // 蜂群下拉
  const swarmSel = el<HTMLSelectElement>("swarm-select");
  if (document.activeElement !== swarmSel) {
    const optionsHtml = data.swarms
      .map(
        (s) =>
          `<option value="${escapeHtml(s.id)}" ${s.id === data.swarm.id ? "selected" : ""}>${escapeHtml(s.title)} (${s.workerCount}人)</option>`,
      )
      .join("");
    if (swarmSel.innerHTML !== optionsHtml) {
      swarmSel.innerHTML = optionsHtml;
    }
  }

  // 模型下拉选项（用于新建成员表单，首项固定为自动遵循策略）
  const addModelSel = el<HTMLSelectElement>("add-model");
  if (addModelSel.options.length === 0 && data.catalog.models.length > 0) {
    addModelSel.innerHTML =
      '<option value="auto" selected>✨ 自动（遵循模型策略 / Agent 决定）</option>' +
      renderGroupedModelOptions(data.catalog.models, {
        isSelected: () => false,
      });
  }

  // @ 快捷插入栏
  const mentionBar = el<HTMLDivElement>("mention-bar");
  const mentionTargets = ["all", ...data.workers.map((w) => w.name)];
  const mentionHtml =
    '<span style="font-size:11px;opacity:0.75">快捷唤醒:</span>' +
    mentionTargets
      .map(
        (name) =>
          `<button type="button" class="btn btn-sm" data-mention="${escapeHtml(name)}">@${escapeHtml(name)}</button>`,
      )
      .join("");
  if (mentionBar.dataset.sig !== mentionTargets.join(",")) {
    mentionBar.dataset.sig = mentionTargets.join(",");
    mentionBar.innerHTML = mentionHtml;
  }

  // 1. 看板列表（按签名防闪烁）
  const boardSig = `${data.swarm.id}:${data.messages.length}:${data.messages[data.messages.length - 1]?.seq ?? 0}`;
  if (boardSig !== lastBoardSignature) {
    lastBoardSignature = boardSig;
    const boardList = el<HTMLDivElement>("board-list");
    const wasNearBottom =
      boardList.scrollHeight - boardList.scrollTop - boardList.clientHeight < 60;

    if (data.messages.length === 0) {
      boardList.innerHTML =
        '<div class="empty">看板暂无消息。你可以点击「蜂群成员」招募 dsh 模型队友，或直接在下方输入指令。</div>';
    } else {
      const workerNames = new Set(data.workers.map((w) => w.name));
      boardList.innerHTML = data.messages
        .map((m) => {
          const modelTag = m.authorModel
            ? `<span class="pill">${escapeHtml(m.authorModel)}</span>`
            : "";
          const authorEl = workerNames.has(m.author)
            ? `<button type="button" class="msg-author-btn" data-open-worker="${escapeHtml(m.author)}" title="点击进入 @${escapeHtml(m.author)} 专属对话与模型切换">#${m.seq} @${escapeHtml(m.author)}</button>`
            : `<span>#${m.seq} @${escapeHtml(m.author)}</span>`;
          return `
            <div class="msg-card kind-${escapeHtml(m.authorKind)}">
              <div class="msg-header">
                <div class="msg-author">
                  ${authorEl}
                  ${modelTag}
                </div>
                <span style="opacity:0.65">${formatTime(m.ts)}</span>
              </div>
              <div class="msg-body">${formatBoardMessageBody(m.content, data.swarm.workspaceRoot)}</div>
            </div>
          `;
        })
        .join("");
    }
    if (wasNearBottom) {
      boardList.scrollTop = boardList.scrollHeight;
    }
  }

  // 2. 成员花名册（若用户正在交互成员的 model 下拉框则跳过本次重绘以免打断）
  const rosterSig = JSON.stringify(
    data.workers.map((w) => [
      w.name,
      w.provider,
      w.model,
      w.imageOverride ?? "default",
      w.thinkingEffort ?? "default",
      w.status,
      w.currentActivity,
      w.usage.totalTokens,
      w.changes.map((c) => `${c.status}:${c.path}`),
    ]),
  );
  const activeInRoster = el<HTMLDivElement>("roster-list").contains(
    document.activeElement,
  );
  if (rosterSig !== lastRosterSignature && !activeInRoster) {
    lastRosterSignature = rosterSig;
    const rosterList = el<HTMLDivElement>("roster-list");
    if (data.workers.length === 0) {
      rosterList.innerHTML =
        '<div class="empty">尚无成员，点击右上角「+ 招募成员」添加你的第一支 dsh 异构蜂群。</div>';
    } else {
      rosterList.innerHTML = data.workers
        .map((w) => {
          const caps = resolveWorkerEffectiveCaps(w, data.catalog.models);
          const matchedInCatalog = data.catalog.models.some(
            (m) => (m.modelId ?? m.id) === w.model && m.provider === w.provider,
          );
          const customCardOption = matchedInCatalog
            ? ""
            : `<option value="${escapeHtml(`${w.provider}/${w.model}`)}" selected>${escapeHtml(w.provider)}/${escapeHtml(w.model)}</option>`;
          const modelOptions =
            customCardOption +
            renderGroupedModelOptions(data.catalog.models, {
              isSelected: (m) => (m.modelId ?? m.id) === w.model && m.provider === w.provider,
            });

          const filesHtml =
            w.changes.length === 0
              ? ""
              : `<div class="file-list">
                  <span style="font-size:11px;opacity:0.75">工作区变更 (${w.changes.length}):</span>
                  ${w.changes
                    .map(
                      (c) =>
                        `<button type="button" class="file-link" data-open-uri="${escapeHtml(c.uri)}">[${escapeHtml(c.status)}] ${escapeHtml(c.path)}</button>`,
                    )
                    .join("")}
                </div>`;

          return `
            <div class="worker-card is-clickable" data-open-worker="${escapeHtml(w.name)}" title="点击进入 @${escapeHtml(w.name)} 专属对话与模型切换">
              <div class="worker-head">
                <div class="worker-title">
                  <span class="dot dot-${escapeHtml(w.status)}"></span>
                  <span>@${escapeHtml(w.name)}</span>
                  <span class="pill">${statusText(w.status)}</span>
                  <span class="pill">${escapeHtml(w.workspaceMode)}${w.branchName ? ` · ${escapeHtml(w.branchName)}` : ""}</span>
                  <span class="pill">推理: ${escapeHtml(caps.effectiveThink)}</span>
                  <span class="pill">识图: ${caps.effectiveImgOn ? "开" : "关"}</span>
                </div>
                <span style="font-size:11px;opacity:0.75">Token: ${w.usage.totalTokens.toLocaleString()}</span>
              </div>
              <div style="font-size:12px">${escapeHtml(w.currentActivity)}</div>
              <div class="worker-meta">
                <span>目录: ${escapeHtml(w.workspaceDir)}</span>
                ${w.sessionId ? `<span>会话: ${escapeHtml(w.sessionId.slice(0, 16))}…</span>` : ""}
              </div>
              <div class="worker-controls">
                <button type="button" class="btn btn-sm btn-primary" data-open-worker="${escapeHtml(w.name)}">对话 / 详情</button>
                <select class="select" style="width:auto;min-width:160px;padding:3px 6px;font-size:11.5px" data-switch-model="${escapeHtml(w.name)}" ${w.status === "working" ? "disabled" : ""}>
                  ${modelOptions}
                </select>
                ${
                  w.status === "working"
                    ? `<button type="button" class="btn btn-sm btn-danger" data-action="interrupt" data-worker="${escapeHtml(w.name)}">中断</button>`
                    : `<button type="button" class="btn btn-sm" data-action="wake" data-worker="${escapeHtml(w.name)}">唤醒检查看板</button>`
                }
                ${
                  w.workspaceMode !== "inherit"
                    ? `<button type="button" class="btn btn-sm" data-action="merge" data-worker="${escapeHtml(w.name)}" ${w.status === "working" ? "disabled" : ""}>合并回主区</button>`
                    : ""
                }
                <button type="button" class="btn btn-sm btn-danger" data-action="kill" data-worker="${escapeHtml(w.name)}">解散</button>
              </div>
              ${filesHtml}
            </div>
          `;
        })
        .join("");
    }
  }

  // 3. 实时追踪选择器与列表
  const traceSel = el<HTMLSelectElement>("trace-worker-select");
  if (!selectedTraceWorker && data.workers.length > 0) {
    selectedTraceWorker = data.workers[0].name;
  } else if (
    selectedTraceWorker &&
    !data.workers.some((w) => w.name === selectedTraceWorker)
  ) {
    selectedTraceWorker = data.workers[0]?.name ?? "";
  }

  const traceOptionsSig = data.workers.map((w) => w.name).join(",");
  if (traceSel.dataset.sig !== traceOptionsSig) {
    traceSel.dataset.sig = traceOptionsSig;
    traceSel.innerHTML =
      data.workers.length === 0
        ? '<option value="">暂无成员</option>'
        : data.workers
            .map(
              (w) =>
                `<option value="${escapeHtml(w.name)}" ${w.name === selectedTraceWorker ? "selected" : ""}>@${escapeHtml(w.name)} (${escapeHtml(w.model)})</option>`,
            )
            .join("");
  }

  const traceWorkerObj = data.workers.find((w) => w.name === selectedTraceWorker);
  const traceItems = traceWorkerObj?.liveTrace ?? [];
  const traceSig = `${selectedTraceWorker}:${traceItems.length}:${traceItems[traceItems.length - 1]?.id ?? ""}`;
  if (traceSig !== lastTraceSignature) {
    lastTraceSignature = traceSig;
    const traceList = el<HTMLDivElement>("trace-list");
    if (traceItems.length === 0) {
      traceList.innerHTML = '<div class="empty">暂无执行轨迹记录。</div>';
    } else {
      traceList.innerHTML = traceItems
        .slice()
        .reverse()
        .map(
          (t) => `
          <div class="trace-item">
            <div style="display:flex;justify-content:space-between;gap:8px">
              <strong>[${escapeHtml(t.kind)}] ${escapeHtml(t.summary)}</strong>
              <span style="opacity:0.6;font-size:11px">${formatTime(t.ts)}</span>
            </div>
            ${t.detail ? `<div class="trace-detail">${escapeHtml(t.detail)}</div>` : ""}
          </div>
        `,
        )
        .join("");
    }
  }

  // 4. 模型分配策略视图
  renderModelPolicy(data);

  // 5. 若单成员专属抽屉处于打开状态，实时同步其模型、轨迹与 1对1 对话
  renderWorkerDrawer(data);
}

function renderWorkerDrawer(data: UiPayload): void {
  if (!activeDrawerWorker) return;
  const w = data.workers.find((item) => item.name === activeDrawerWorker);
  if (!w) {
    closeWorkerDrawer();
    return;
  }

  const dot = el<HTMLSpanElement>("drawer-worker-dot");
  dot.className = `dot dot-${w.status}`;
  el<HTMLElement>("drawer-worker-title").textContent = `@${w.name}`;
  el<HTMLSpanElement>("drawer-worker-status").textContent = statusText(w.status);
  el<HTMLSpanElement>("drawer-worker-tokens").textContent =
    `Token: ${w.usage.totalTokens.toLocaleString()}`;
  el<HTMLButtonElement>("drawer-tab-trace").textContent =
    `实时 Trace (${w.liveTrace.length})`;

  const latestTrace = w.liveTrace[w.liveTrace.length - 1];
  const activityText = latestTrace
    ? `${w.currentActivity} · 最新: [${latestTrace.kind}] ${latestTrace.summary}`
    : w.currentActivity;
  const activityBar = el<HTMLDivElement>("drawer-activity-bar");
  activityBar.textContent = activityText;
  activityBar.title = activityText;

  // 模型下拉、能力覆写与快捷控制按钮（聚焦下拉时跳过更新，避免展开菜单被打断）
  const modelSel = el<HTMLSelectElement>("drawer-model-select");
  const imgSel = el<HTMLSelectElement>("drawer-image-select");
  const thinkSel = el<HTMLSelectElement>("drawer-thinking-select");
  const isEditingControl =
    document.activeElement === modelSel ||
    document.activeElement === imgSel ||
    document.activeElement === thinkSel;
  const imgOverrideVal = w.imageOverride ?? "default";
  const thinkVal = w.thinkingEffort ?? "default";
  const caps = resolveWorkerEffectiveCaps(w, data.catalog.models);
  const controlsSig = `${w.name}:${w.provider}:${w.model}:${imgOverrideVal}:${thinkVal}:${caps.defaultImgText}:${caps.defaultThink}:${w.status}:${w.workspaceMode}:${data.catalog.models.length}`;
  if (controlsSig !== lastDrawerControlsSig && !isEditingControl) {
    lastDrawerControlsSig = controlsSig;
    modelSel.disabled = w.status === "working";
    const matchedInCatalog = data.catalog.models.some(
      (m) => (m.modelId ?? m.id) === w.model && m.provider === w.provider,
    );
    const customOptionHtml = matchedInCatalog
      ? ""
      : `<option value="${escapeHtml(`${w.provider}/${w.model}`)}" selected>${escapeHtml(w.provider)}/${escapeHtml(w.model)}</option>`;
    modelSel.innerHTML =
      customOptionHtml +
      renderGroupedModelOptions(data.catalog.models, {
        isSelected: (m) => (m.modelId ?? m.id) === w.model && m.provider === w.provider,
      });

    const defaultImgOpt = imgSel.querySelector<HTMLOptionElement>('option[value="default"]');
    if (defaultImgOpt) {
      defaultImgOpt.textContent = `识图: 默认(${caps.defaultImgText})`;
    }
    imgSel.disabled = w.status === "working";
    imgSel.value = imgOverrideVal;

    const defaultThinkOpt = thinkSel.querySelector<HTMLOptionElement>('option[value="default"]');
    if (defaultThinkOpt) {
      defaultThinkOpt.textContent = `推理: 默认(${caps.defaultThink})`;
    }
    thinkSel.disabled = w.status === "working";
    thinkSel.value = thinkVal;

    el<HTMLDivElement>("drawer-actions").innerHTML = [
      w.status === "working"
        ? `<button type="button" class="btn btn-sm btn-danger" data-drawer-action="interrupt">中断</button>`
        : `<button type="button" class="btn btn-sm" data-drawer-action="wake">唤醒</button>`,
      w.workspaceMode !== "inherit"
        ? `<button type="button" class="btn btn-sm" data-drawer-action="merge" ${w.status === "working" ? "disabled" : ""}>合并</button>`
        : "",
      `<button type="button" class="btn btn-sm btn-danger" data-drawer-action="kill">解散</button>`,
    ].join("");
  }

  // 主体区域：按子标签轻量渲染
  const relatedMsgs = data.messages.filter(
    (m) =>
      m.author === w.name ||
      m.mentions.includes(w.name) ||
      m.mentions.includes("all"),
  );
  const bodySig =
    activeDrawerTab === "chat"
      ? `chat:${w.name}:${relatedMsgs.length}:${relatedMsgs[relatedMsgs.length - 1]?.seq ?? 0}`
      : activeDrawerTab === "trace"
        ? `trace:${w.name}:${w.liveTrace.length}:${latestTrace?.id ?? ""}`
        : `info:${w.name}:${w.workspaceDir}:${w.branchName ?? ""}:${w.sessionId ?? ""}:${w.changes.map((c) => `${c.status}:${c.path}`).join(",")}`;

  if (bodySig === lastDrawerBodySig) return;
  lastDrawerBodySig = bodySig;

  const body = el<HTMLDivElement>("drawer-body");
  const wasNearBottom =
    body.scrollHeight - body.scrollTop - body.clientHeight < 60;

  if (activeDrawerTab === "chat") {
    if (relatedMsgs.length === 0) {
      body.innerHTML = `<div class="empty">还没有与 @${escapeHtml(w.name)} 的专属对话记录。直接在下方输入消息即可 0 Gemini Token 唤醒它。</div>`;
    } else {
      body.innerHTML = relatedMsgs
        .map((m) => {
          const modelTag = m.authorModel
            ? `<span class="pill">${escapeHtml(m.authorModel)}</span>`
            : "";
          return `
            <div class="msg-card kind-${escapeHtml(m.authorKind)}">
              <div class="msg-header">
                <div class="msg-author">
                  <span>#${m.seq} @${escapeHtml(m.author)}</span>
                  ${modelTag}
                </div>
                <span style="opacity:0.65">${formatTime(m.ts)}</span>
              </div>
              <div class="msg-body">${formatBoardMessageBody(m.content, data.swarm.workspaceRoot)}</div>
            </div>
          `;
        })
        .join("");
      if (wasNearBottom) {
        body.scrollTop = body.scrollHeight;
      }
    }
    return;
  }

  if (activeDrawerTab === "trace") {
    if (w.liveTrace.length === 0) {
      body.innerHTML = '<div class="empty">暂无执行轨迹记录。</div>';
    } else {
      body.innerHTML = w.liveTrace
        .slice()
        .reverse()
        .map(
          (t) => `
          <div class="trace-item">
            <div style="display:flex;justify-content:space-between;gap:8px">
              <strong>[${escapeHtml(t.kind)}] ${escapeHtml(t.summary)}</strong>
              <span style="opacity:0.6;font-size:11px">${formatTime(t.ts)}</span>
            </div>
            ${t.detail ? `<div class="trace-detail">${escapeHtml(t.detail)}</div>` : ""}
          </div>
        `,
        )
        .join("");
    }
    return;
  }

  const filesHtml =
    w.changes.length === 0
      ? '<span style="opacity:0.7">暂无未合并的工作区文件变更</span>'
      : w.changes
          .map(
            (c) =>
              `<button type="button" class="file-link" data-open-uri="${escapeHtml(c.uri)}">[${escapeHtml(c.status)}] ${escapeHtml(c.path)}</button>`,
          )
          .join("");

  body.innerHTML = `
    <div class="drawer-info-card">
      <strong>基本信息</strong>
      <div>角色: ${escapeHtml(w.role)}</div>
      <div>模型: ${escapeHtml(w.provider)} / ${escapeHtml(w.model)}</div>
      <div>当前生效能力: 推理=${escapeHtml(caps.effectiveThink)} · 识图=${caps.effectiveImgOn ? "开" : "关"}</div>
      <div>工作区模式: ${escapeHtml(w.workspaceMode)}${w.branchName ? ` (${escapeHtml(w.branchName)})` : ""}</div>
      <div>目录: ${escapeHtml(w.workspaceDir)}</div>
      ${w.sessionId ? `<div>持久化会话: ${escapeHtml(w.sessionId)}</div>` : ""}
      ${w.lastError ? `<div style="color:#f85149">最近错误: ${escapeHtml(w.lastError)}</div>` : ""}
    </div>
    <div class="drawer-info-card">
      <strong>任务简报 (Brief)</strong>
      <div class="drawer-brief">${escapeHtml(w.brief)}</div>
    </div>
    <div class="drawer-info-card">
      <strong>工作区变更 (${w.changes.length})</strong>
      ${filesHtml}
    </div>
  `;
}

function renderModelPolicy(data: UiPayload): void {
  const policy = data.modelPolicy ?? { mode: "auto", roles: {}, updatedAt: 0 };
  const policyPanel = el<HTMLElement>("panel-policy");
  if (policyPanel.contains(document.activeElement)) return;

  const sig = JSON.stringify({
    mode: policy.mode,
    roles: policy.roles,
    models: data.catalog.models.map((m) => m.id),
  });
  if (sig === lastPolicySignature) return;
  lastPolicySignature = sig;

  document
    .querySelectorAll<HTMLInputElement>('input[name="policy-mode"]')
    .forEach((radio) => {
      radio.checked = radio.value === policy.mode;
    });
  document
    .querySelectorAll<HTMLElement>("[data-mode-card]")
    .forEach((card) => {
      card.classList.toggle("active", card.dataset.modeCard === policy.mode);
    });

  const rolesBox = el<HTMLDivElement>("policy-roles-box");
  rolesBox.classList.toggle("policy-disabled", policy.mode !== "custom");

  const rolesList = el<HTMLDivElement>("policy-roles-list");
  rolesList.innerHTML = ROLE_PRESETS.map((preset) => {
    const selectedVal = policy.roles?.[preset.key] || "auto";
    const modelOpts = renderGroupedModelOptions(data.catalog.models, {
      isSelected: (m) => selectedVal === m.id,
      formatLabel: (m) => {
        const badgeText = m.badges && m.badges.length > 0 ? ` [${m.badges.join(" / ")}]` : "";
        const mult =
          typeof m.creditMultiplier === "number"
            ? m.creditMultiplier === 0
              ? " · 免费(0x)"
              : ` · ${m.creditMultiplier}x`
            : "";
        return `${m.name} (${m.id})${badgeText}${mult}`;
      },
    });

    return `
      <div class="role-policy-row">
        <div class="role-policy-info">
          <span class="role-policy-name">${escapeHtml(preset.title)}</span>
          <span class="role-policy-desc">${escapeHtml(preset.desc)}</span>
        </div>
        <select class="select role-policy-select" data-role-policy="${escapeHtml(preset.key)}" ${policy.mode !== "custom" ? "disabled" : ""}>
          <option value="auto" ${selectedVal === "auto" ? "selected" : ""}>✨ 自动（由 Agent 选择最适合的模型）</option>
          ${modelOpts}
        </select>
      </div>
    `;
  }).join("");
}

async function refreshState(refreshModels = false): Promise<void> {
  if (isPolling) return;
  isPolling = true;
  try {
    const payload = await callAppTool("app_get_state", {
      traceWorker: selectedTraceWorker || undefined,
      refreshModels,
    });
    if (payload) renderAll(payload);
  } catch {
    // 轮询出错时静默跳过，等待下次刷新
  } finally {
    isPolling = false;
  }
}

function setupEventListeners(): void {
  // Tab 切换
  document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.tab ?? "board";
      document
        .querySelectorAll<HTMLButtonElement>(".tab-btn")
        .forEach((b) => b.classList.toggle("active", b === btn));
      document
        .querySelectorAll<HTMLElement>(".panel")
        .forEach((p) => p.classList.toggle("active", p.id === `panel-${target}`));
      if (target === "trace") {
        void refreshState();
      }
    });
  });

  // 快捷点击策略徽章跳转「模型策略」Tab
  el<HTMLButtonElement>("policy-chip").addEventListener("click", () => {
    const tabBtn = document.querySelector<HTMLButtonElement>('.tab-btn[data-tab="policy"]');
    tabBtn?.click();
  });

  // 切换模型分配策略模式（自动 / 自定义）
  el<HTMLElement>("panel-policy").addEventListener("change", async (e) => {
    const target = e.target as HTMLInputElement | HTMLSelectElement;
    if (target.name === "policy-mode") {
      const mode = target.value === "custom" ? "custom" : "auto";
      try {
        lastPolicySignature = "";
        const payload = await callAppTool("app_set_model_policy", { mode });
        if (payload) renderAll(payload);
        showToast(
          mode === "auto"
            ? "已切换为「自动」模式（由 Agent 自行选择模型）"
            : "已切换为「自定义」模式（可按角色分配模型）",
        );
      } catch (err) {
        showToast(`策略更新失败: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }

    const roleKey = (target as HTMLSelectElement).dataset?.rolePolicy;
    if (roleKey) {
      const val = target.value || "auto";
      try {
        lastPolicySignature = "";
        const payload = await callAppTool("app_set_model_policy", {
          mode: "custom",
          roles: { [roleKey]: val },
        });
        if (payload) renderAll(payload);
        showToast(
          val === "auto"
            ? `已将角色「${roleKey}」设为自动选择`
            : `已将角色「${roleKey}」固定为 ${val}`,
        );
      } catch (err) {
        showToast(`设置失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  });

  el<HTMLButtonElement>("btn-reset-policy").addEventListener("click", async () => {
    const roles: Record<string, string> = {};
    for (const r of ROLE_PRESETS) {
      roles[r.key] = "auto";
    }
    try {
      lastPolicySignature = "";
      const payload = await callAppTool("app_set_model_policy", { roles });
      if (payload) renderAll(payload);
      showToast("已将全部角色重置为自动选择");
    } catch (err) {
      showToast(`重置失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // 切换蜂群
  el<HTMLSelectElement>("swarm-select").addEventListener("change", async (e) => {
    closeWorkerDrawer();
    const targetId = (e.target as HTMLSelectElement).value;
    const payload = await callAppTool("app_worker_action", {
      action: "switch_swarm",
      value: targetId,
    });
    if (payload) {
      lastBoardSignature = "";
      lastRosterSignature = "";
      lastTraceSignature = "";
      renderAll(payload);
    }
  });

  // 新建蜂群
  el<HTMLButtonElement>("btn-new-swarm").addEventListener("click", async () => {
    closeWorkerDrawer();
    const payload = await callAppTool("app_worker_action", {
      action: "new_swarm",
      value: `蜂群 ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`,
    });
    if (payload) {
      lastBoardSignature = "";
      lastRosterSignature = "";
      lastTraceSignature = "";
      renderAll(payload);
      showToast("已新建空白蜂群");
    }
  });

  el<HTMLButtonElement>("btn-refresh").addEventListener("click", () => {
    void refreshState(true);
    showToast("已刷新状态与模型列表");
  });

  // 结论发回主对话
  el<HTMLButtonElement>("btn-send-chat").addEventListener("click", async () => {
    if (!currentData) return;
    const recent = currentData.messages.slice(-5);
    const summary = [
      `以下是 DSH 蜂群「${currentData.swarm.title}」的最新协作结论（共 ${currentData.workers.length} 名成员）：`,
      ...recent.map((m) => `- [${m.author}${m.authorModel ? `/${m.authorModel}` : ""}] ${m.content}`),
    ].join("\n\n");
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: summary }],
    });
    showToast("已将蜂群结论发回主对话");
  });

  // 快捷插入 @mention
  el<HTMLDivElement>("mention-bar").addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-mention]");
    if (!btn) return;
    const input = el<HTMLTextAreaElement>("post-input");
    const tag = `@${btn.dataset.mention} `;
    input.value = input.value ? `${input.value.trimEnd()} ${tag}` : tag;
    input.focus();
  });

  // 发送看板消息
  const submitPost = async () => {
    const input = el<HTMLTextAreaElement>("post-input");
    const content = input.value.trim();
    if (!content) return;
    input.disabled = true;
    try {
      const payload = await callAppTool("app_post_message", { content });
      input.value = "";
      if (payload) renderAll(payload);
    } catch (err) {
      showToast(`发送失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      input.disabled = false;
      input.focus();
    }
  };

  el<HTMLButtonElement>("btn-post").addEventListener("click", () => void submitPost());
  el<HTMLTextAreaElement>("post-input").addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void submitPost();
    }
  });

  // 招募表单显隐
  el<HTMLButtonElement>("btn-toggle-add").addEventListener("click", () => {
    const form = el<HTMLFormElement>("add-worker-form");
    form.style.display = form.style.display === "none" ? "flex" : "none";
  });
  el<HTMLButtonElement>("btn-cancel-add").addEventListener("click", () => {
    el<HTMLFormElement>("add-worker-form").style.display = "none";
  });

  el<HTMLFormElement>("add-worker-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = el<HTMLInputElement>("add-name").value.trim().toLowerCase();
    const customModel = el<HTMLInputElement>("add-custom-model").value.trim();
    const rawModel = el<HTMLSelectElement>("add-model").value;
    const finalModel = customModel || (rawModel === "auto" ? undefined : rawModel);
    const workspace = el<HTMLSelectElement>("add-workspace").value;
    const imageOverride = el<HTMLSelectElement>("add-image-override").value;
    const thinkingEffort = el<HTMLSelectElement>("add-thinking-effort").value;
    const brief = el<HTMLTextAreaElement>("add-brief").value.trim();
    if (!name || !brief) return;

    try {
      const payload = await callAppTool("app_add_worker", {
        name,
        model: finalModel,
        imageOverride: imageOverride === "default" ? undefined : imageOverride,
        thinkingEffort: thinkingEffort === "default" ? undefined : thinkingEffort,
        workspace,
        brief,
      });
      el<HTMLFormElement>("add-worker-form").reset();
      el<HTMLSelectElement>("add-model").value = "auto";
      el<HTMLFormElement>("add-worker-form").style.display = "none";
      if (payload) renderAll(payload);
      showToast(`已启动成员 @${name}`);
    } catch (err) {
      showToast(`招募失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // 看板中点击小蜜蜂作者名直达专属抽屉，或点击截图预览芯片直接打开图片
  el<HTMLDivElement>("board-list").addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;
    const shotBtn = target.closest<HTMLButtonElement>("[data-open-uri]");
    if (shotBtn?.dataset.openUri) {
      await openFileUri(shotBtn.dataset.openUri);
      return;
    }
    const btn = target.closest<HTMLElement>("[data-open-worker]");
    const name = btn?.dataset.openWorker;
    if (name) {
      openWorkerDrawer(name);
    }
  });

  // 成员卡片交互（委托事件：打开文件 / 执行操作 / 点击卡片或按钮进入专属对话抽屉）
  el<HTMLDivElement>("roster-list").addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;
    const fileBtn = target.closest<HTMLButtonElement>("[data-open-uri]");
    if (fileBtn) {
      const uri = fileBtn.dataset.openUri;
      if (uri) await openFileUri(uri);
      return;
    }

    const actionBtn = target.closest<HTMLButtonElement>("[data-action]");
    if (actionBtn) {
      const action = actionBtn.dataset.action;
      const workerName = actionBtn.dataset.worker;
      if (!action || !workerName) return;

      try {
        const payload = await callAppTool("app_worker_action", {
          action,
          workerName,
        });
        if (payload) renderAll(payload);
        showToast(`已执行 ${action} -> @${workerName}`);
      } catch (err) {
        showToast(`操作失败: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }

    // 避免点击下拉框或输入框误触打开抽屉
    if (target.closest("select, input, textarea")) return;
    const openEl = target.closest<HTMLElement>("[data-open-worker]");
    const workerName = openEl?.dataset.openWorker;
    if (workerName) {
      openWorkerDrawer(workerName);
    }
  });

  // 单成员专属抽屉交互事件
  el<HTMLButtonElement>("btn-drawer-close").addEventListener("click", () => {
    closeWorkerDrawer();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && activeDrawerWorker) {
      closeWorkerDrawer();
    }
  });

  el<HTMLDivElement>("drawer-subtabs").addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-drawer-tab]");
    const tab = btn?.dataset.drawerTab as "chat" | "trace" | "info" | undefined;
    if (!tab || tab === activeDrawerTab) return;
    activeDrawerTab = tab;
    lastDrawerBodySig = "";
    syncDrawerSubtabs();
    if (currentData) renderWorkerDrawer(currentData);
  });

  el<HTMLSelectElement>("drawer-model-select").addEventListener("change", async (e) => {
    if (!activeDrawerWorker) return;
    const targetModel = (e.target as HTMLSelectElement).value;
    const workerName = activeDrawerWorker;
    try {
      const payload = await callAppTool("app_worker_action", {
        action: "switch_model",
        workerName,
        model: targetModel,
      });
      lastDrawerControlsSig = "";
      if (payload) renderAll(payload);
      showToast(`已将 @${workerName} 切换为 ${targetModel}`);
    } catch (err) {
      showToast(`切换失败: ${err instanceof Error ? err.message : String(err)}`);
      lastDrawerControlsSig = "";
      void refreshState();
    }
  });

  const updateDrawerCapabilityOptions = async () => {
    if (!activeDrawerWorker) return;
    const workerName = activeDrawerWorker;
    const imageOverride = el<HTMLSelectElement>("drawer-image-select").value;
    const thinkingEffort = el<HTMLSelectElement>("drawer-thinking-select").value;
    try {
      const payload = await callAppTool("app_worker_action", {
        action: "update_options",
        workerName,
        imageOverride,
        thinkingEffort,
      });
      lastDrawerControlsSig = "";
      if (payload) renderAll(payload);
      showToast(`已更新 @${workerName} 临时能力覆写`);
    } catch (err) {
      showToast(`更新失败: ${err instanceof Error ? err.message : String(err)}`);
      lastDrawerControlsSig = "";
      void refreshState();
    }
  };

  el<HTMLSelectElement>("drawer-image-select").addEventListener(
    "change",
    () => void updateDrawerCapabilityOptions(),
  );
  el<HTMLSelectElement>("drawer-thinking-select").addEventListener(
    "change",
    () => void updateDrawerCapabilityOptions(),
  );

  el<HTMLDivElement>("drawer-actions").addEventListener("click", async (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-drawer-action]");
    const action = btn?.dataset.drawerAction;
    if (!action || !activeDrawerWorker) return;
    const workerName = activeDrawerWorker;
    try {
      const payload = await callAppTool("app_worker_action", {
        action,
        workerName,
      });
      lastDrawerControlsSig = "";
      if (action === "kill") {
        closeWorkerDrawer();
      }
      if (payload) renderAll(payload);
      showToast(`已执行 ${action} -> @${workerName}`);
    } catch (err) {
      showToast(`操作失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  el<HTMLDivElement>("drawer-body").addEventListener("click", async (e) => {
    const fileBtn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-open-uri]");
    if (fileBtn?.dataset.openUri) {
      await openFileUri(fileBtn.dataset.openUri);
    }
  });

  const submitDrawerMessage = async () => {
    if (!activeDrawerWorker) return;
    const input = el<HTMLTextAreaElement>("drawer-input");
    const raw = input.value.trim();
    if (!raw) return;
    const workerName = activeDrawerWorker;
    const mentionPattern = new RegExp(`(?<![a-zA-Z0-9._-])@${workerName}(?![a-zA-Z0-9_-])`, "i");
    const content = mentionPattern.test(raw) ? raw : `@${workerName} ${raw}`;

    input.disabled = true;
    try {
      const payload = await callAppTool("app_post_message", { content });
      input.value = "";
      activeDrawerTab = "chat";
      syncDrawerSubtabs();
      lastDrawerBodySig = "";
      if (payload) renderAll(payload);
      const body = el<HTMLDivElement>("drawer-body");
      body.scrollTop = body.scrollHeight;
      showToast(`已发送给 @${workerName}（0 Gemini Token）`);
    } catch (err) {
      showToast(`发送失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      input.disabled = false;
      input.focus();
    }
  };

  el<HTMLButtonElement>("btn-drawer-send").addEventListener("click", () => void submitDrawerMessage());
  el<HTMLTextAreaElement>("drawer-input").addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void submitDrawerMessage();
    }
  });

  el<HTMLDivElement>("roster-list").addEventListener("change", async (e) => {
    const sel = e.target as HTMLSelectElement;
    const workerName = sel.dataset.switchModel;
    if (!workerName) return;
    try {
      const payload = await callAppTool("app_worker_action", {
        action: "switch_model",
        workerName,
        model: sel.value,
      });
      if (payload) renderAll(payload);
      showToast(`已将 @${workerName} 切换为 ${sel.value}`);
    } catch (err) {
      showToast(`切换失败: ${err instanceof Error ? err.message : String(err)}`);
      void refreshState();
    }
  });

  el<HTMLSelectElement>("trace-worker-select").addEventListener("change", (e) => {
    selectedTraceWorker = (e.target as HTMLSelectElement).value;
    lastTraceSignature = "";
    void refreshState();
  });
}

async function boot(): Promise<void> {
  setupEventListeners();

  // 必须在 connect() 之前注册通知处理器
  app.ontoolinput = () => {
    el<HTMLSpanElement>("working-badge").textContent = "加载中...";
  };
  app.ontoolresult = (result) => {
    if (result?.structuredContent) {
      renderAll(result.structuredContent as unknown as UiPayload);
    }
  };
  app.ontoolcancelled = () => {
    void refreshState();
  };
  app.onhostcontextchanged = (ctx) => {
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  };

  await app.connect();

  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities();
  if (caps && "message" in caps && caps.message) {
    el<HTMLButtonElement>("btn-send-chat").style.display = "inline-flex";
  }

  await refreshState();
  pollTimer = window.setInterval(() => {
    void refreshState();
  }, 1500);
  window.addEventListener("beforeunload", () => {
    if (pollTimer !== null) window.clearInterval(pollTimer);
  });
}

void boot();
