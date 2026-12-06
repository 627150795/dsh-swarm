import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_REPO = process.env.DSH_SWARM_VERIFY_REPO || join(tmpdir(), "dsh-swarm-verify");

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`断言失败: ${msg}`);
  }
}

async function main() {
  // 0. 准备临时 Git 仓库
  rmSync(TEST_REPO, { recursive: true, force: true });
  mkdirSync(TEST_REPO, { recursive: true });
  writeFileSync(join(TEST_REPO, "README.md"), "# DSH Swarm E2E Verify\n", "utf8");
  execFileSync("git", ["init"], { cwd: TEST_REPO });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: TEST_REPO });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: TEST_REPO });
  execFileSync("git", ["add", "-A"], { cwd: TEST_REPO });
  execFileSync("git", ["commit", "-m", "init"], { cwd: TEST_REPO });

  // 1. 通过真实 stdio 连接 dist/mcp-server.mjs
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(PLUGIN_ROOT, "dist", "mcp-server.mjs"), "--isolated"],
    cwd: TEST_REPO,
  });
  const client = new Client(
    { name: "e2e-verifier", version: "0.1.0" },
    { capabilities: {} },
  );

  let createdSwarmId = "";

  try {
    await client.connect(transport);
    console.log("[1/7] MCP Server 连接成功");

    // 2. 验证工具和 UI 资源元数据
    const toolsRes = await client.listTools();
    const dshTool = toolsRes.tools.find((t) => t.name === "dsh_swarm");
    const panelTool = toolsRes.tools.find((t) => t.name === "dsh_swarm_panel");
    assert(Boolean(dshTool), "应注册 dsh_swarm 工具");
    assert(Boolean(panelTool), "应注册 dsh_swarm_panel 工具");
    assert(
      panelTool._meta?.ui?.resourceUri === "ui://dsh-swarm/app.html",
      "dsh_swarm_panel 缺少 _meta.ui.resourceUri",
    );
    assert(
      Array.isArray(panelTool._meta?.["com.google.antigravity/ui"]?.entrypoints),
      "dsh_swarm_panel 缺少 entrypoints",
    );

    const resList = await client.listResources();
    const appResMeta = resList.resources.find((r) => r.uri === "ui://dsh-swarm/app.html");
    assert(Boolean(appResMeta), "应注册 ui://dsh-swarm/app.html 资源");

    const readRes = await client.readResource({ uri: "ui://dsh-swarm/app.html" });
    const htmlItem = readRes.contents[0];
    assert(htmlItem.mimeType === "text/html;profile=mcp-app", "MIME 类型必须为 text/html;profile=mcp-app");
    assert(typeof htmlItem.text === "string" && htmlItem.text.length > 1000, "app.html 内容为空");
    assert(!/<script\s+[^>]*src=/i.test(htmlItem.text), "app.html 不得包含外链 script");
    assert(!/<link\s+[^>]*href=/i.test(htmlItem.text), "app.html 不得包含外链 link");
    console.log(`[2/7] UI 资源自包含校验通过 (${(htmlItem.text.length / 1024).toFixed(1)} KB)`);

    // 3. 验证模型目录读取
    const modelsRes = await client.callTool({
      name: "dsh_swarm",
      arguments: { action: "models" },
    });
    const catalog = modelsRes.structuredContent?.catalog;
    assert(Array.isArray(catalog?.models) && catalog.models.length > 0, "未能读取本机 dsh 模型目录");
    console.log(`[3/7] 成功读取 ${catalog.models.length} 个本机 dsh 模型 (默认: ${catalog.defaultModel})`);

    // 选择两个可用模型测试异构调用
    const enabledIds = catalog.models.filter((m) => m.enabled).map((m) => m.id);
    const modelA = enabledIds[0] ?? catalog.defaultModel;
    const modelB = catalog.models.find((m) => m.id === "glm-5.3-flash")?.id ?? enabledIds[1] ?? modelA;
    console.log(`      选用异构模型: writer=${modelA}, checker=${modelB}`);

    // 4. 新建测试蜂群并先招募 checker 让其就位产生 sessionId
    const newRes = await client.callTool({
      name: "dsh_swarm",
      arguments: {
        action: "new",
        title: "E2E验证蜂群",
        workspaceRoot: TEST_REPO,
      },
    });
    createdSwarmId = newRes.structuredContent?.swarm?.id ?? "";
    assert(Boolean(createdSwarmId), "未能获取新建 swarmId");

    await client.callTool({
      name: "dsh_swarm",
      arguments: {
        action: "add",
        name: "checker",
        model: modelB,
        workspace: "inherit",
        brief: "先调用 mcp__swarm__team_status 查看团队，然后调用 mcp__swarm__board_post 发一句“checker 已就位待命”（绝对不要写 @任何人），随后立即结束本轮。",
      },
    });
    const waitChecker = await client.callTool({
      name: "dsh_swarm",
      arguments: { action: "wait", name: "checker", timeoutSec: 120 },
    });
    const checkerInit = waitChecker.structuredContent?.workers?.find((w) => w.name === "checker");
    if (checkerInit?.status !== "waiting") {
      console.error("checker 详情:", JSON.stringify(checkerInit, null, 2));
    }
    assert(Boolean(checkerInit?.sessionId), "checker 未产生持久化 sessionId");
    assert(checkerInit?.status === "waiting", `checker 初始状态应为 waiting，实际为 ${checkerInit?.status} (${checkerInit?.lastError ?? ""})`);
    console.log(`[4/7] checker 已就位 (sessionId=${checkerInit.sessionId}, model=${checkerInit.model})`);

    // 5. 招募 writer（branch worktree 模式），写文件并通过 @checker 自动唤醒 checker
    const seqBeforeWriter = waitChecker.structuredContent?.swarm?.nextSeq ?? 0;
    await client.callTool({
      name: "dsh_swarm",
      arguments: {
        action: "add",
        name: "writer",
        model: modelA,
        workspace: "branch",
        brief: "在你的当前工作目录下创建一个文件 hello.txt，内容为 hello dsh swarm。完成后必须调用 mcp__swarm__board_post，在内容中明确写出 '@checker 我已创建 hello.txt，请回复确认已收到（不要再 @writer）'。",
      },
    });

    const waitAll = await client.callTool({
      name: "dsh_swarm",
      arguments: { action: "wait", timeoutSec: 180 },
    });
    const payload = waitAll.structuredContent;
    const writer = payload?.workers?.find((w) => w.name === "writer");
    const checkerAfter = payload?.workers?.find((w) => w.name === "checker");

    assert(writer?.status === "waiting", `writer 应回到 waiting，实际: ${writer?.status} (${writer?.lastError ?? ""})`);
    assert(checkerAfter?.status === "waiting", `checker 应回到 waiting，实际: ${checkerAfter?.status} (${checkerAfter?.lastError ?? ""})`);
    assert(checkerAfter?.sessionId === checkerInit.sessionId, "checker 应复用同一持久化 sessionId");

    const postAfter = (payload?.messages ?? []).filter((m) => m.seq >= seqBeforeWriter);
    const writerPosted = postAfter.some((m) => m.author === "writer");
    const checkerReplied = postAfter.some((m) => m.author === "checker");
    assert(writerPosted, "看板未收到 writer 的发帖");
    assert(checkerReplied, "看板未收到 checker 被 @mention 自动唤醒后的回复");
    console.log(`[5/7] 真机 @mention 闭环成功：writer 发帖唤醒 checker (${checkerAfter.model}) 完成回复！`);
    console.log(`      writer token=${writer.usage.totalTokens}, checker token=${checkerAfter.usage.totalTokens}`);

    // 6. 验证 merge 与 kill Worktree
    const mergeRes = await client.callTool({
      name: "dsh_swarm",
      arguments: { action: "merge", name: "writer" },
    });
    console.log(`[6/7] merge 结果: ${mergeRes.content?.[0]?.text}`);
    assert(existsSync(join(TEST_REPO, "hello.txt")), "merge 后主工作区应存在 hello.txt");
    const mergedContent = readFileSync(join(TEST_REPO, "hello.txt"), "utf8");
    console.log(`      hello.txt 内容: ${JSON.stringify(mergedContent.trim())}`);

    await client.callTool({
      name: "dsh_swarm",
      arguments: { action: "kill", name: "writer" },
    });
    await client.callTool({
      name: "dsh_swarm",
      arguments: { action: "kill", name: "checker" },
    });
    console.log("[7/7] kill 清理 worktree 完成，全链路验证通过！");
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 400));
    rmSync(TEST_REPO, { recursive: true, force: true });
    // 清理本次测试生成的蜂群 JSON 以便用户打开面板时看到干净状态
    if (createdSwarmId) {
      rmSync(join(PLUGIN_ROOT, "data", "swarms", `${createdSwarmId}.json`), { force: true });
      rmSync(join(PLUGIN_ROOT, "data", "patches", createdSwarmId), { recursive: true, force: true });
      rmSync(join(PLUGIN_ROOT, "data", "active-swarm.json"), { force: true });
    }
  }
}

main().catch((err) => {
  console.error("E2E 验证失败:", err);
  process.exit(1);
});
