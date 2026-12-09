import { createInterface } from "node:readline";

interface CliArgs {
  api: string;
  swarm: string;
  worker: string;
  reviewToken?: string;
}

function parseCliArgs(argv: string[]): CliArgs {
  const result: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const val = argv[i + 1];
    if (val !== undefined && !val.startsWith("--")) {
      result[key] = val;
      i += 1;
    }
  }
  if (!result.api || !result.swarm || !result.worker) {
    throw new Error("worker-board-mcp 缺少必要参数: --api, --swarm, --worker");
  }
  return {
    api: result.api.replace(/\/+$/, ""),
    swarm: result.swarm,
    worker: result.worker,
    reviewToken: result["review-token"],
  };
}

const TOOL_DEFINITIONS = [
  {
    name: "board_read",
    description:
      "读取当前蜂群共享消息板的历史消息和发给自己的未读 @mention。",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "最多返回的最新消息条数，默认 30",
        },
        sinceSeq: {
          type: "number",
          description: "仅返回 seq 大于该值的消息",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "board_post",
    description:
      "向当前蜂群共享消息板发帖。在 content 中使用 @<成员名>（或 @all）即可直接唤醒对应队友继续处理（例如 @reviewer 请审查刚才的改动）。",
    inputSchema: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "要发布的消息正文，可包含 @成员名 或 @all",
        },
      },
      required: ["content"],
      additionalProperties: false,
    },
  },
  {
    name: "closeout_review",
    description: "As the assigned independent reviewer, record the current candidate verdict and evidence; do not use a [done] message instead.",
    inputSchema: {
      type:"object", additionalProperties:false, required:["taskId","revision","sha256","pass","evidence"],
      properties:{taskId:{type:"string"},revision:{type:"integer"},sha256:{type:"string"},pass:{type:"boolean"},evidence:{type:"string"}},
    },
  },
  {
    name: "team_status",
    description:
      "查看当前蜂群的所有成员名称、角色、底层模型、运行状态（working/waiting/error/killed）及工作区分支。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "spawn_helper",
    description:
      "在当前蜂群中招募一名新队友协助完成子任务。新队友会自动收到你的 brief 并开始执行。",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "队友名称，仅允许小写字母、数字、- 和 _，长度 1-24",
        },
        brief: {
          type: "string",
          description: "给新队友的任务说明与完成标准",
        },
        model: {
          type: "string",
          description: "可选：指定底层 dsh 模型 ID（如 deepseek-v4-pro、glm-5.4）",
        },
        workspace: {
          type: "string",
          enum: ["inherit", "share", "branch"],
          description: "可选：工作区模式，默认 inherit",
        },
      },
      required: ["name", "brief"],
      additionalProperties: false,
    },
  },
];

function sendJsonRpc(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function sendResult(id: string | number | null, result: unknown): void {
  sendJsonRpc({ jsonrpc: "2.0", id, result });
}

function sendError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): void {
  sendJsonRpc({
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  });
}

async function callInternalApi(
  args: CliArgs,
  path: string,
  body: Record<string, unknown>,
): Promise<{ ok: boolean; text: string }> {
  const response = await fetch(`${args.api}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      swarmId: args.swarm,
      workerName: args.worker,
      ...body,
    }),
  });
  const text = await response.text();
  let parsed: { ok?: boolean; text?: string; error?: string } | undefined;
  try {
    parsed = JSON.parse(text) as { ok?: boolean; text?: string; error?: string };
  } catch {
    // ignore
  }
  if (!response.ok || parsed?.ok === false) {
    return {
      ok: false,
      text: parsed?.error ?? `HTTP ${response.status}: ${text}`,
    };
  }
  return {
    ok: true,
    text: parsed?.text ?? text,
  };
}

async function handleToolCall(
  args: CliArgs,
  name: string,
  toolArgs: Record<string, unknown>,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  let result: { ok: boolean; text: string };
  switch (name) {
    case "board_read":
      result = await callInternalApi(args, "/internal/board/read", {
        limit: typeof toolArgs.limit === "number" ? toolArgs.limit : 30,
        sinceSeq: typeof toolArgs.sinceSeq === "number" ? toolArgs.sinceSeq : undefined,
      });
      break;
    case "board_post":
      if (typeof toolArgs.content !== "string" || !toolArgs.content.trim()) {
        return {
          content: [{ type: "text", text: "参数错误：content 不能为空字符串" }],
          isError: true,
        };
      }
      result = await callInternalApi(args, "/internal/board/post", {
        content: toolArgs.content,
      });
      break;
    case "closeout_review":
      result = await callInternalApi(args,"/internal/closeout/review",{
        reviewToken:args.reviewToken,
        review:toolArgs,
      });
      break;
    case "team_status":
      result = await callInternalApi(args, "/internal/team/status", {});
      break;
    case "spawn_helper":
      if (
        typeof toolArgs.name !== "string" ||
        typeof toolArgs.brief !== "string"
      ) {
        return {
          content: [{ type: "text", text: "参数错误：需要 name 和 brief" }],
          isError: true,
        };
      }
      result = await callInternalApi(args, "/internal/team/spawn", {
        name: toolArgs.name,
        brief: toolArgs.brief,
        model: typeof toolArgs.model === "string" ? toolArgs.model : undefined,
        workspace:
          typeof toolArgs.workspace === "string" ? toolArgs.workspace : undefined,
      });
      break;
    default:
      return {
        content: [{ type: "text", text: `未知工具: ${name}` }],
        isError: true,
      };
  }

  return {
    content: [{ type: "text", text: result.text }],
    ...(result.ok ? {} : { isError: true }),
  };
}

function main(): void {
  const cliArgs = parseCliArgs(process.argv.slice(2));
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: {
      id?: string | number | null;
      method?: string;
      params?: Record<string, unknown>;
    };
    try {
      msg = JSON.parse(trimmed) as typeof msg;
    } catch (error) {
      process.stderr.write(`worker-board-mcp JSON 解析失败: ${String(error)}\n`);
      return;
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    const method = msg.method ?? "";
    const params = msg.params ?? {};

    if (!hasId) {
      // 通知类消息（如 notifications/initialized）无需响应
      return;
    }

    const id = msg.id ?? null;

    if (method === "initialize") {
      const requestedVersion =
        typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : "2024-11-05";
      sendResult(id, {
        protocolVersion: requestedVersion,
        capabilities: { tools: {} },
        serverInfo: {
          name: "dsh-swarm-board",
          version: "0.1.0",
        },
        instructions: [
          `你是蜂群「${cliArgs.swarm}」中的成员 @${cliArgs.worker}。`,
          "请通过 mcp__swarm__board_read 查看看板上下文，完成任务后务必调用 mcp__swarm__board_post 汇报结果，",
          "如需其他队友配合、审查或接力，请在消息中直接写 @<成员名> 或 @all。",
        ].join(" "),
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools: TOOL_DEFINITIONS });
      return;
    }

    if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      const toolArgs =
        params.arguments && typeof params.arguments === "object"
          ? (params.arguments as Record<string, unknown>)
          : {};
      handleToolCall(cliArgs, toolName, toolArgs)
        .then((res) => sendResult(id, res))
        .catch((err) =>
          sendResult(id, {
            content: [
              {
                type: "text",
                text: `调用看板失败: ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
            isError: true,
          }),
        );
      return;
    }

    sendError(id, -32601, `不支持的 MCP 方法: ${method}`);
  });

  rl.on("close", () => {
    process.exit(0);
  });
}

main();
