import { existsSync, readFileSync } from "node:fs";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { execViaDaemon, getLiveDaemonUrl } from "./daemon-client.js";
import { SwarmOrchestrator } from "./orchestrator.js";
import { resolveDistFile } from "./paths.js";

const APP_URI = "ui://dsh-swarm/app.html";

function resolveAppHtmlPath(): string {
  return resolveDistFile("app.html");
}

function loadAppHtml(): string {
  const htmlPath = resolveAppHtmlPath();
  if (!existsSync(htmlPath)) {
    return `<!doctype html><html><body><p>未找到构建产物 ${htmlPath}，请先运行 npm run build。</p></body></html>`;
  }
  return readFileSync(htmlPath, "utf8");
}

function stripSchemaExtras(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(stripSchemaExtras);
  }
  if (node && typeof node === "object") {
    const obj = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === "$schema" || k === "additionalProperties") continue;
      out[k] = stripSchemaExtras(v);
    }
    return out;
  }
  return node;
}

const PLAN_SCHEMA = z
  .object({
    goal: z.object({
      title: z.string(),
      line: z.string(),
    }),
    tasks: z.record(z.string()),
    threads: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        goal: z.string(),
        tasks: z.array(z.string()),
      }),
    ),
  })
  .optional()
  .describe("可选：自定义官方 Swarm Overview 面板的目标与任务分组结构");

const DSH_SWARM_INPUT_SHAPE = {
  action: z
    .enum([
      "status",
      "board",
      "models",
      "new",
      "title",
      "plan",
      "add",
      "post",
      "wait",
      "model",
      "interrupt",
      "merge",
      "finish",
      "closeout_prepare",
      "closeout_status",
      "closeout_stop",
      "policy",
      "kill",
    ])
    .optional()
    .describe("要执行的蜂群操作，默认 status"),
  swarmId: z
    .string()
    .optional()
    .describe("可选：显式指定目标蜂群 ID；多会话并发时建议与 conversationId 配合传入以避免串台"),
  conversationId: z
    .string()
    .optional()
    .describe("传入当前对话的 Conversation ID（可将蜂群实时镜像到官方 Swarm 面板，并作为多会话隔离路由键）"),
  plan: PLAN_SCHEMA,
  acceptance: z.object({ artifact:z.string(), sha256:z.string(), tasks:z.array(z.object({id:z.string(),implementer:z.string(),reviewer:z.string()})).min(1).max(100) }).optional().describe("Pin a candidate for closeout_prepare: project-relative file, SHA-256, and all required task IDs and independent reviewers."),
  title: z.string().optional().describe("蜂群标题（用于 new 或 title）"),
  workspaceRoot: z
    .string()
    .optional()
    .describe("项目工作区绝对路径（默认当前目录，建议在 add/new 时显式传入）"),
  name: z
    .string()
    .optional()
    .describe("Worker 名称（小写字母/数字/-/_，1-24位）；action=interrupt 时省略或传 all 可批量中断全部运行中成员"),
  role: z.string().optional().describe("Worker 角色中文描述"),
  brief: z.string().optional().describe("给 Worker 的任务简报与完成标准"),
  model: z
    .string()
    .optional()
    .describe("指定 dsh 模型 ID（支持 provider/model 如 deepseek/deepseek-reasoner，传 auto 表示遵循模型策略）"),
  imageOverride: z
    .enum(["default", "on", "off"])
    .optional()
    .describe("蜂群级临时识图开关覆写（default 跟随配置，on/off 仅对本次 Worker 生效）"),
  thinkingEffort: z
    .enum(["default", "off", "low", "medium", "high", "max"])
    .optional()
    .describe("蜂群级临时推理强度覆写（default 跟随模型默认）"),
  fork: z
    .string()
    .optional()
    .describe("可选：传 coordinator 自动继承当前主对话高信号上下文，或传现有成员名继承其交付与轨迹"),
  contextFiles: z
    .array(z.string())
    .optional()
    .describe("可选：额外注入 Worker 系统提示的规范/文档路径列表（默认还会自动探测工作区 AGENTS.md 与 CLAUDE.md）"),
  overridePolicy: z
    .boolean()
    .optional()
    .describe("是否临时覆盖全局自定义角色模型策略（仅当用户在当前对话明确指定其他模型时传 true）"),
  policyMode: z
    .enum(["auto", "custom"])
    .optional()
    .describe("action=policy 时设置模型分配模式：auto（由 Agent 自行选择）或 custom（按角色自定义）"),
  roleModels: z
    .record(z.string())
    .optional()
    .describe("action=policy 时配置各角色模型（键为 architect/coder/reviewer/tester/researcher/default，值为模型 ID 或 auto）"),
  workspace: z
    .enum(["inherit", "share", "branch"])
    .optional()
    .describe("工作区模式：inherit 共享主目录，share 复制未提交改动到独立 worktree，branch 从 HEAD 建干净 worktree"),
  n: z
    .number()
    .int()
    .min(1)
    .max(8)
    .optional()
    .describe("批量创建同构 Worker 数量 (<name>-1 .. <name>-n)"),
  tasks: z
    .array(z.string())
    .optional()
    .describe("按任务分片批量创建 Worker (<name>-1 .. <name>-k)"),
  content: z
    .string()
    .optional()
    .describe("看板消息正文（action=post 时必填，支持 @worker 或 @all；也可用于 action=finish 的结案总结）"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe("action=board 时返回的最近消息条数，默认 30"),
  timeoutSec: z
    .number()
    .min(1)
    .max(3600)
    .optional()
    .describe("action=wait 时的最长等待秒数，默认 180（异步后台等待可传 1800~3600）"),
  wakeOnCoordinator: z
    .boolean()
    .optional()
    .describe("action=wait 时是否在任意成员/看门狗 @coordinator 时提前唤醒退出，默认 true"),
  maxAutoWakes: z
    .number()
    .int()
    .min(0)
    .max(100)
    .optional()
    .describe("Worker 间自动互@最大唤醒次数（默认 20）"),
};

async function main(): Promise<void> {
  const argv = new Set(process.argv.slice(2));
  const isDaemonMode = argv.has("--daemon");
  const isIsolated = argv.has("--isolated");

  const orchestrator = new SwarmOrchestrator();

  if (isDaemonMode) {
    await orchestrator.ensureStarted({ writeDaemonFile: true });
    // 保持守护进程常驻运行，直到收到终止信号
    const keepAlive = setInterval(() => {}, 60_000);
    const shutdownDaemon = async () => {
      clearInterval(keepAlive);
      await orchestrator.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdownDaemon);
    process.on("SIGTERM", shutdownDaemon);
    return;
  }

  // MCP Stdio 模式：若当前尚无后台守护进程，自己启动本地服务（非 --isolated 时顺便对外注册 daemon.json）
  const localOnly = isIsolated;
  const runTool = async (
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ text: string; structured: Record<string, unknown> }> => {
    if (!localOnly) {
      const liveUrl = await getLiveDaemonUrl();
      if (liveUrl) {
        return execViaDaemon(liveUrl, toolName, args);
      }
      await orchestrator.ensureStarted({ writeDaemonFile: true });
    } else {
      await orchestrator.ensureStarted({ writeDaemonFile: false });
    }

    if (toolName === "dsh_swarm" || toolName === "dsh_swarm_panel") {
      return orchestrator.execDshSwarm(args);
    }
    const url = await orchestrator.ensureStarted({ writeDaemonFile: !localOnly });
    return execViaDaemon(url, toolName, args);
  };

  if (!localOnly) {
    const existingUrl = await getLiveDaemonUrl();
    if (!existingUrl) {
      await orchestrator.ensureStarted({ writeDaemonFile: true });
    }
  } else {
    await orchestrator.ensureStarted({ writeDaemonFile: false });
  }

  const server = new McpServer(
    { name: "dsh-swarm", version: "0.1.0" },
    {
      capabilities: {
        resources: {},
        tools: {},
      },
    },
  );

  // 1. 注册 MCP App 备用自研 UI 资源
  registerAppResource(
    server,
    "DSH 蜂群交互面板",
    APP_URI,
    {
      description: "实时展示 DSH 异构蜂群状态、共享消息板、实时追踪与 Git Worktree 文件变更。",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: loadAppHtml(),
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    }),
  );

  // 2. 注册主工具 dsh_swarm（纯标准 MCP 工具，不附带 _meta.ui，确保各版本客户端稳定暴露给模型）
  server.registerTool(
    "dsh_swarm",
    {
      title: "DSH 蜂群",
      description: [
        "调度本机 DeepSeek Harness (dsh) 多模型蜂群在后台去中心化协作（Worker 间 @mention 互评不消耗 Gemini Token）。",
        "新建蜂群（action=\"new\"）请优先直接调用 dsh_swarm_panel({ action: \"new\", conversationId, ... }) 一步完成建群并自动在右侧弹出「DSH 蜂群」面板；多会话并发时后续 add/post/wait/interrupt/merge/finish 建议继续传入 conversationId 或 swarmId 防串台；只要本会话已启动过蜂群，用户后续所有修改与返工均应通过 action=\"post\" @原班成员继续推进，勿由主控直接代改。",
      ].join("\n"),
      inputSchema: DSH_SWARM_INPUT_SHAPE,
    },
    async (args) => {
      const res = await runTool("dsh_swarm", args as Record<string, unknown>);
      return {
        content: [{ type: "text", text: res.text }],
        structuredContent: res.structured,
      };
    },
  );

  // 3. 注册独立 UI 面板入口工具 dsh_swarm_panel（用于打开备用自研面板，返回 structuredContent）
  registerAppTool(
    server,
    "dsh_swarm_panel",
    {
      title: "DSH 蜂群交互面板",
      description: "在右侧边栏自动打开/刷新「DSH 蜂群」交互面板，推荐直接用本工具执行 action=\"new\"（传入 conversationId、title、workspaceRoot、plan）实现建群一步自动弹窗并与官方 Swarm 面板并排协作；支持查看完整 Trace、0 Gemini Token 定向 @ 修改、在线换模型及能力覆写。",
      inputSchema: DSH_SWARM_INPUT_SHAPE,
      _meta: {
        ui: {
          resourceUri: APP_URI,
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "DSH 蜂群" },
            { type: "global", title: "DSH 蜂群" },
          ],
        },
      },
    },
    async (args) => {
      const res = await runTool("dsh_swarm_panel", args as Record<string, unknown>);
      return {
        content: [{ type: "text", text: res.text }],
        structuredContent: res.structured,
      };
    },
  );

  // 4. 仅 UI 可见工具（visibility: ["app"]）
  registerAppTool(
    server,
    "app_get_state",
    {
      title: "获取蜂群实时状态",
      description: "供侧边栏 UI 轮询获取完整蜂群、消息板、文件变更与 Trace 数据。",
      inputSchema: {
        swarmId: z.string().optional(),
        traceWorker: z.string().optional(),
        refreshModels: z.boolean().optional(),
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const res = await runTool("app_get_state", args as Record<string, unknown>);
      return {
        content: [{ type: "text", text: res.text }],
        structuredContent: res.structured,
      };
    },
  );

  registerAppTool(
    server,
    "app_post_message",
    {
      title: "在面板向看板发帖",
      description: "人类在侧边栏面板直接发帖并 @唤醒 DSH 成员，零 Gemini Token。",
      inputSchema: {
        swarmId: z.string().optional(),
        content: z.string().min(1),
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const res = await runTool("app_post_message", args as Record<string, unknown>);
      return {
        content: [{ type: "text", text: res.text }],
        structuredContent: res.structured,
      };
    },
  );

  registerAppTool(
    server,
    "app_add_worker",
    {
      title: "在面板招募新成员",
      description: "在侧边栏直接招募 DSH Worker，指定模型与工作区隔离模式。",
      inputSchema: {
        swarmId: z.string().optional(),
        name: z.string().min(1),
        brief: z.string().min(1),
        role: z.string().optional(),
        model: z.string().optional(),
        imageOverride: z.enum(["default", "on", "off"]).optional(),
        thinkingEffort: z.enum(["default", "off", "low", "medium", "high", "max"]).optional(),
        fork: z.string().optional(),
        contextFiles: z.array(z.string()).optional(),
        workspace: z.enum(["inherit", "share", "branch"]).optional(),
        workspaceRoot: z.string().optional(),
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const res = await runTool("app_add_worker", args as Record<string, unknown>);
      return {
        content: [{ type: "text", text: res.text }],
        structuredContent: res.structured,
      };
    },
  );

  registerAppTool(
    server,
    "app_worker_action",
    {
      title: "面板控制蜂群动作",
      description: "执行中断、销毁、切换模型、合并 Worktree、手动唤醒或切换蜂群。",
      inputSchema: {
        swarmId: z.string().optional(),
        action: z.enum([
          "interrupt",
          "kill",
          "switch_model",
          "update_options",
          "merge",
          "wake",
          "switch_swarm",
          "new_swarm",
          "set_max_auto_wakes",
          "set_title",
          "set_workspace_root",
        ]),
        workerName: z.string().optional(),
        model: z.string().optional(),
        imageOverride: z.enum(["default", "on", "off"]).optional(),
        thinkingEffort: z.enum(["default", "off", "low", "medium", "high", "max"]).optional(),
        value: z.union([z.string(), z.number()]).optional(),
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const res = await runTool("app_worker_action", args as Record<string, unknown>);
      return {
        content: [{ type: "text", text: res.text }],
        structuredContent: res.structured,
      };
    },
  );

  registerAppTool(
    server,
    "app_set_model_policy",
    {
      title: "设置模型分配策略",
      description: "在面板切换自动或按角色自定义 DSH 模型分配策略。",
      inputSchema: {
        mode: z.enum(["auto", "custom"]).optional(),
        roles: z.record(z.string()).optional(),
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const res = await runTool("app_set_model_policy", args as Record<string, unknown>);
      return {
        content: [{ type: "text", text: res.text }],
        structuredContent: res.structured,
      };
    },
  );

  // 剥离 tools/list 中每个工具 inputSchema 里的 $schema 与 additionalProperties，兼容严格 Schema 宿主
  const internalHandlers = (
    server.server as unknown as {
      _requestHandlers?: Map<
        string,
        (req: unknown, extra: unknown) => Promise<{ tools?: Array<Record<string, unknown>> }>
      >;
    }
  )._requestHandlers;
  const origListTools = internalHandlers?.get("tools/list");
  if (origListTools && internalHandlers) {
    internalHandlers.set("tools/list", async (req, extra) => {
      const res = await origListTools(req, extra);
      if (res?.tools) {
        res.tools = res.tools.map((t) => ({
          ...t,
          inputSchema: stripSchemaExtras(t.inputSchema),
        }));
      }
      return res;
    });
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = async () => {
    await orchestrator.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  process.stderr.write(`dsh-swarm server fatal: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
