import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, "..");
const DIST_DIR = join(PLUGIN_ROOT, "dist");
const CLI_PATH = join(DIST_DIR, "cli.mjs");
const MCP_SERVER_PATH = join(DIST_DIR, "mcp-server.mjs");

function getTestRoot() {
  if (process.env.DSH_SWARM_BOUNDARY_DIR?.trim()) {
    return resolve(process.env.DSH_SWARM_BOUNDARY_DIR.trim());
  }
  return join(tmpdir(), "dsh-swarm-boundary-test");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function forceKillPid(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      // ignore
    }
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }
}

async function runCli(env, argsObjOrList) {
  const isArray = Array.isArray(argsObjOrList);
  const cmdArgs = isArray ? [CLI_PATH, ...argsObjOrList] : [CLI_PATH, "-"];
  return await new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, cmdArgs, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("close", (code) => {
      if (code === 0) resolveRun({ stdout: stdout.trim(), stderr: stderr.trim() });
      else rejectRun(new Error(`cli exited ${code}: ${stderr || stdout}`));
    });
    if (!isArray) {
      child.stdin.write(JSON.stringify(argsObjOrList));
    }
    child.stdin.end();
  });
}

async function postAdmin(apiUrl, tool, args) {
  const res = await fetch(`${apiUrl}/internal/admin/exec`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tool, args }),
  });
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

async function runGit(cwd, args) {
  const { stdout, stderr } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

function setupMockEnvironment(testRoot) {
  assert.ok(!existsSync(testRoot), "Use a fresh isolated test root; refusing to remove an existing path.");
  mkdirSync(testRoot, { recursive: true });

  const dataDir = join(testRoot, "data");
  const appDataDir = join(testRoot, "app-data");
  const dshHome = join(testRoot, "dsh-home");
  const repoDir = join(testRoot, "repo");
  const pidsDir = join(testRoot, "pids");
  const mockDshPath = join(testRoot, "mock-dsh.mjs");
  const shotSrcPath = join(testRoot, "demo-shot.png");

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, "brain"), { recursive: true });
  mkdirSync(join(dshHome, "profiles", "desktop"), { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(pidsDir, { recursive: true });

  // 写入 1x1 合法 PNG 文件用于 Screenshot 测试
  const oneByOnePng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  writeFileSync(shotSrcPath, oneByOnePng);

  // 写入极简 desktop/cordis.patch.yml
  writeFileSync(join(dshHome, "profiles", "desktop", "cordis.patch.yml"), "[]\n", "utf8");

  // 写入可控 Mock DSH 可执行脚本：支持 --dump-config 与真实 stdio/HTTP 看板回传、孙进程派生、静默、报错
  const mockDshSource = `
import { readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";

const argv = process.argv.slice(2);
if (argv.includes("--dump-config")) {
  const yamlOut = \`- id: agent-default-model
  name: agent-default-model
  config:
    provider: workbuddy
    model: deepseek-v4.1-flash
- id: dsh-connect-workbuddy
  name: dsh-connect-workbuddy
  config:
    pool:
      enabled: true
    modelIds:
      - deepseek-v4.1-flash
      - deepseek-v4-pro
      - glm-5.4
    defaultThinkingEfforts:
      deepseek-v4.1-flash: high
      deepseek-v4-pro: high
    imageModelIds:
      - deepseek-v4.1-flash
- id: tool-agent-team
  name: '@deepseek-ai/dsh-experimental-tool-agent-team'
\`;
  process.stdout.write(yamlOut);
  process.exit(0);
}

const patchIdx = argv.indexOf("--patch");
const patchPath = patchIdx >= 0 ? argv[patchIdx + 1] : "";
const patchText = patchPath ? readFileSync(patchPath, "utf8") : "";
const patchLines = patchText.split(/\\r?\\n/).map((l) => l.trim().replace(/^-\\s*/, "").replace(/^'|'$/g, ""));
const findFlagVal = (flag) => {
  const idx = patchLines.indexOf(flag);
  return idx >= 0 && idx + 1 < patchLines.length ? patchLines[idx + 1] : "";
};
const apiUrl = findFlagVal("--api");
const swarmId = findFlagVal("--swarm");
const workerName = findFlagVal("--worker") || "unknown";

const prompt = readFileSync(0, "utf8");
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

async function boardPost(content) {
  if (!apiUrl) return;
  await fetch(apiUrl + "/internal/board/post", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ swarmId, workerName, content }),
  });
}

async function boardRead() {
  if (!apiUrl) return "";
  const r = await fetch(apiUrl + "/internal/board/read", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ swarmId, workerName, limit: 20 }),
  });
  const j = await r.json();
  return j.text || "";
}

async function main() {
  emit({ type: "session", sessionId: "mock-sess-" + workerName });
  emit({ type: "status", phase: "turn_start" });

  const rc=prompt.match(/\\[TEST_CLOSEOUT_REVIEW:([A-Za-z0-9+/=]+)\\]/);
  if(rc){
    const review=JSON.parse(Buffer.from(rc[1],"base64").toString("utf8"));
    const bridge=spawn(process.execPath, [process.env.DSH_SWARM_TEST_BRIDGE,"--api",apiUrl,"--swarm",swarmId,"--worker",workerName,"--review-token",findFlagVal("--review-token")], {stdio:["pipe","pipe","pipe"],windowsHide:true});
    let reply="";
    bridge.stdout.on("data",d=>{reply+=d.toString(); if(reply.includes("\\n"))bridge.kill();});
    const closed=new Promise((resolve,reject)=>{bridge.once("close",resolve);bridge.once("error",reject);});
    bridge.stdin.write(JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"closeout_review",arguments:review}})+"\\n");
    await closed;
    const result=JSON.parse(reply.trim()).result;
    if(!result || (!result.isError && !result.content?.[0]?.text?.includes("Review recorded")))throw Error("Unexpected review bridge reply");
    await boardPost(result.content?.[0]?.text||"Review outcome missing");
    return;
  }
  if (prompt.includes("[TEST_ERROR]")) {
    emit({ type: "error", message: "模拟模型调用失败 503" });
    setTimeout(() => process.exit(2), 450);
    return;
  }

  if (prompt.includes("[TEST_SLEEP_5S]")) {
    emit({ type: "thinking", text: "**伴随长任务运行 5 秒**" });
    setTimeout(async () => {
      await boardPost("[done] 伴随任务已完成");
      emit({ type: "final", text: "done" });
      process.exit(0);
    }, 5000);
    return;
  }

  if (prompt.includes("[TEST_SLEEP_TREE]")) {
    const pidDirMatch = /\\[PID_DIR:([^\\]]+)\\]/.exec(prompt);
    const pidDir = pidDirMatch ? pidDirMatch[1] : process.cwd();
    const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    writeFileSync(join(pidDir, workerName + "-child.pid"), String(process.pid), "utf8");
    writeFileSync(join(pidDir, workerName + "-grandchild.pid"), String(grandchild.pid), "utf8");
    emit({ type: "thinking", text: "**准备长任务睡眠测试进程树**" });
    setTimeout(() => process.exit(0), 120000);
    return;
  }

  if (prompt.includes("[TEST_STALL]")) {
    // 故意不产出任何后续 stdout 事件，让看门狗捕捉
    setTimeout(() => process.exit(0), 120000);
    return;
  }

  if (prompt.includes("[TEST_WAIT_AGENT_STUCK]")) {
    emit({ type: "tool_call", tool: "wait_agent", input: { timeout: 600 } });
    setTimeout(() => process.exit(0), 30000);
    return;
  }

  await boardRead();

  if (prompt.includes("[TEST_PING_COORD]")) {
    emit({ type: "tool_call", tool: "mcp__swarm__board_post" });
    await boardPost("@coordinator 需要总控协助处理边界分歧");
    emit({ type: "final", text: "已请求总控" });
    process.exit(0);
    return;
  }

  if (prompt.includes("[TEST_RELAY_TO_B]")) {
    emit({ type: "tool_call", tool: "mcp__swarm__board_post" });
    await boardPost("@workerb 请接力检查（用于测试 maxAutoWakes 熔断）");
    emit({ type: "final", text: "已转交 workerb" });
    process.exit(0);
    return;
  }

  if (prompt.includes("[TEST_SCREENSHOT]")) {
    const shotMatch = /\\[SHOT_PATH:([^\\]]+)\\]/.exec(prompt);
    const shotPath = shotMatch ? shotMatch[1] : "";
    emit({ type: "tool_call", tool: "mcp__swarm__board_post" });
    await boardPost("[done] UI 检查完成\\nScreenshot: " + shotPath + " | 边界测试验收截图");
    emit({ type: "final", text: "[done] UI 检查完成" });
    process.exit(0);
    return;
  }

  if (prompt.includes("[TEST_REWORK]")) {
    emit({ type: "tool_call", tool: "mcp__swarm__board_post" });
    await boardPost("[done] 已按二次返工指令完成中文版更新");
    emit({ type: "final", text: "[done] 二次返工完成" });
    process.exit(0);
    return;
  }

  emit({ type: "tool_call", tool: "mcp__swarm__board_post" });
  await boardPost("[done] " + workerName + " 默认测试任务完成");
  emit({ type: "status", phase: "step_end", usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, cacheReadTokens: 0, reasoningTokens: 0 } });
  emit({ type: "final", text: "[done] ok" });
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(String(err) + "\\n");
  process.exit(1);
});
`;
  writeFileSync(mockDshPath, mockDshSource, "utf8");

  return {
    testRoot,
    dataDir,
    appDataDir,
    dshHome,
    repoDir,
    pidsDir,
    mockDshPath,
    shotSrcPath,
  };
}

async function initGitRepo(repoDir) {
  await runGit(repoDir, ["init"]);
  await runGit(repoDir, ["config", "user.email", "test@example.com"]);
  await runGit(repoDir, ["config", "user.name", "BoundaryTester"]);
  writeFileSync(
    join(repoDir, "AGENTS.md"),
    "# Test Repo Rules\n- Must keep all tests passing and write comments in Chinese.\n",
    "utf8",
  );
  writeFileSync(join(repoDir, "fileA.txt"), "line1\nline2\n", "utf8");
  writeFileSync(
    join(repoDir, "shared.txt"),
    "top-line\nmid-1\nmid-2\nmid-3\nmid-4\nmid-5\nbottom-line\n",
    "utf8",
  );
  await runGit(repoDir, ["add", "-A"]);
  await runGit(repoDir, ["commit", "-m", "init"]);
}

async function main() {
  const envPaths = setupMockEnvironment(getTestRoot());
  await initGitRepo(envPaths.repoDir);

  const testEnv = {
    ...process.env,
    DSH_SWARM_DATA_DIR: envPaths.dataDir,
    ANTIGRAVITY_SIDECAR_APP_DATA_DIR: envPaths.appDataDir,
    DSH_HOME: envPaths.dshHome,
    DSH_BIN_JS: envPaths.mockDshPath,
    DSH_SWARM_TEST_BRIDGE: join(DIST_DIR,"worker-board-mcp.mjs"),
    DSH_SWARM_STALL_TIMEOUT_SEC: "2",
    DSH_SWARM_LOGICAL_STALL_SEC: "2",
    DSH_SWARM_WATCHDOG_INTERVAL_SEC: "1",
  };

  let daemonChild = null;
  const results = [];
  const recordPass = (name, detail) => {
    console.log(`PASS [${name}] ${detail}`);
    results.push({ name, status: "PASS", detail });
  };

  try {
    // 准备一个伪造的 Antigravity 主会话 transcript 供边界 8 测试 fork: "coordinator"
    const convA = "aaaaaaaa-1111-4111-8111-111111111111";
    const convB = "bbbbbbbb-2222-4222-8222-222222222222";
    const convFork = "cccccccc-3333-4333-8333-333333333333";

    const convATranscriptDir = join(envPaths.appDataDir, "brain", convA, ".system_generated", "logs");
    mkdirSync(convATranscriptDir, { recursive: true });
    writeFileSync(
      join(convATranscriptDir, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>\n请帮我把视频改中文\n</USER_REQUEST>" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", content: "已决定使用 12px 点阵字体" }),
      ].join("\n") + "\n",
      "utf8",
    );

    // 启动隔离的正式守护进程（dist/mcp-server.mjs --daemon）
    daemonChild = spawn(process.execPath, [MCP_SERVER_PATH, "--daemon"], {
      env: testEnv,
      stdio: "ignore",
      windowsHide: true,
    });

    let apiUrl = "";
    const deadline = Date.now() + 10_000;
    const daemonJsonPath = join(envPaths.dataDir, "daemon.json");
    while (Date.now() < deadline) {
      if (existsSync(daemonJsonPath)) {
        try {
          const info = JSON.parse(readFileSync(daemonJsonPath, "utf8"));
          if (info.apiUrl) {
            const h = await fetch(`${info.apiUrl}/internal/health`);
            if (h.ok) {
              apiUrl = info.apiUrl;
              break;
            }
          }
        } catch {
          // retry
        }
      }
      await sleep(150);
    }
    assert.ok(apiUrl, "隔离守护进程未能在 10 秒内就绪");

    // ---------------------------------------------------------
    // 边界 1：HTTP 服务端零超时 (requestTimeout === 0) + 长连接 wait
    // ---------------------------------------------------------
    const health = await (await fetch(`${apiUrl}/internal/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.requestTimeout, 0, "HTTP Server requestTimeout 必须为 0");
    await runCli(testEnv, { action: "new", title: "Swarm-A", conversationId: convA, workspaceRoot: envPaths.repoDir });
    const swarmAId = (await postAdmin(apiUrl, "app_get_state", {})).structured.swarm.id;
    const waitQuick = await runCli(testEnv, ["wait", "--conversationId", convA, "--timeoutSec", "2"]);
    assert.match(waitQuick.stdout, /回到待命状态/);
    recordPass("边界1-零超时长连接", `health.requestTimeout=${health.requestTimeout}, wait CLI 响应正常`);

    // ---------------------------------------------------------
    // 边界 2：多会话并发隔离防串台
    // ---------------------------------------------------------
    await runCli(testEnv, { action: "new", title: "Swarm-B", conversationId: convB, workspaceRoot: envPaths.repoDir });
    const swarmBId = (await postAdmin(apiUrl, "app_get_state", {})).structured.swarm.id;
    assert.notEqual(swarmAId, swarmBId, "两个会话必须创建独立蜂群 ID");

    // 确认 active-swarm 此时指向 B，然后不切 activeSwarm，带 conversationId=convA 操刀 Swarm-A
    const activePtrBefore = JSON.parse(readFileSync(join(envPaths.dataDir, "active-swarm.json"), "utf8")).activeSwarmId;
    assert.equal(activePtrBefore, swarmBId);

    await runCli(testEnv, {
      action: "post",
      conversationId: convA,
      content: "ONLY_FOR_CONV_A",
    });
    const activePtrAfter = JSON.parse(readFileSync(join(envPaths.dataDir, "active-swarm.json"), "utf8")).activeSwarmId;
    assert.equal(activePtrAfter, swarmBId, "操作 convA 时绝不能覆写全局 active-swarm.json");

    const boardA = await runCli(testEnv, ["board", "--conversationId", convA, "--limit", "10"]);
    const boardB = await runCli(testEnv, ["board", "--conversationId", convB, "--limit", "10"]);
    assert.match(boardA.stdout, /ONLY_FOR_CONV_A/);
    assert.doesNotMatch(boardB.stdout, /ONLY_FOR_CONV_A/, "convB 绝不能收到 convA 的消息");
    recordPass("边界2-多会话隔离防串台", `SwarmA(${swarmAId}) 与 SwarmB(${swarmBId}) 消息与活跃指针完全隔离`);

    // ---------------------------------------------------------
    // 边界 3：finish 结案 -> 二次返工 post -> 再 finish + 原生面板 board.jsonl 无重复 seq
    // ---------------------------------------------------------
    await runCli(testEnv, {
      action: "add",
      conversationId: convA,
      name: "coder",
      role: "核心编码",
      brief: "完成第一轮任务",
      workspaceRoot: envPaths.repoDir,
    });
    await runCli(testEnv, { action: "wait", conversationId: convA, timeoutSec: 20 });
    await runCli(testEnv, { action: "finish", conversationId: convA, content: "第一轮验收通过" });

    // 第二轮直接用 post 唤醒已结案的原班 coder 执行返工（不建新群、不新建 worker）
    await runCli(testEnv, {
      action: "post",
      conversationId: convA,
      content: "@coder [TEST_REWORK] 请把视频全片改成中文版本",
    });
    await runCli(testEnv, { action: "wait", conversationId: convA, timeoutSec: 20 });
    await runCli(testEnv, { action: "finish", conversationId: convA, content: "第二轮中文返工结案" });

    const nativeSwarmDirA = join(envPaths.appDataDir, "brain", convA, ".system_generated", "swarm");
    const boardJsonlLines = readFileSync(join(nativeSwarmDirA, "board.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const seqs = boardJsonlLines.map((x) => x.seq);
    assert.equal(new Set(seqs).size, seqs.length, "board.jsonl 绝不能出现重复 seq");
    for (let i = 1; i < seqs.length; i++) {
      assert.ok(seqs[i] > seqs[i - 1], "board.jsonl seq 必须严格递增");
    }
    assert.ok(boardJsonlLines.some((x) => x.text.includes("中文版更新")));
    assert.equal(boardJsonlLines[boardJsonlLines.length - 1].agent, "coordinator");
    assert.ok(boardJsonlLines[boardJsonlLines.length - 1].text.startsWith("[done]"));
    const nativeMembersA = JSON.parse(readFileSync(join(nativeSwarmDirA, "members.json"), "utf8"));
    const headSeqA = seqs[seqs.length - 1];
    assert.equal(nativeMembersA.members.coordinator.wake_mode, "working", "coordinator.wake_mode 必须保持为 working 防止宿主误推通知");
    assert.equal(nativeMembersA.members.coordinator.last_nudged_seq, headSeqA, "coordinator.last_nudged_seq 必须拉齐 headSeq 防止重复唤醒");
    assert.equal(nativeMembersA.members.coordinator.wait_since, headSeqA, "coordinator.wait_since 必须拉齐 headSeq");
    assert.equal(nativeMembersA.members.coordinator.last_park_blocked_seq, headSeqA, "coordinator.last_park_blocked_seq 必须拉齐 headSeq");
    recordPass("边界3-二次返工与原生零重复", `两轮 finish->post->finish 闭环通过，board.jsonl 共 ${seqs.length} 条严格递增无重复`);

    // ---------------------------------------------------------
    // 边界 4：批量 interrupt（无 name & name="all"）+ Windows 进程树无孙进程僵尸
    // ---------------------------------------------------------
    await runCli(testEnv, {
      action: "add",
      conversationId: convA,
      name: "sleeper1",
      brief: `[TEST_SLEEP_TREE] [PID_DIR:${envPaths.pidsDir}]`,
      workspaceRoot: envPaths.repoDir,
    });
    await runCli(testEnv, {
      action: "add",
      conversationId: convA,
      name: "sleeper2",
      brief: `[TEST_SLEEP_TREE] [PID_DIR:${envPaths.pidsDir}]`,
      workspaceRoot: envPaths.repoDir,
    });

    // 等两个 Worker 均派生出孙进程并写完 PID 文件
    const pidFilesExpected = [
      join(envPaths.pidsDir, "sleeper1-child.pid"),
      join(envPaths.pidsDir, "sleeper1-grandchild.pid"),
      join(envPaths.pidsDir, "sleeper2-child.pid"),
      join(envPaths.pidsDir, "sleeper2-grandchild.pid"),
    ];
    const pidDeadline = Date.now() + 10_000;
    while (Date.now() < pidDeadline) {
      if (pidFilesExpected.every((f) => existsSync(f))) break;
      await sleep(100);
    }
    assert.ok(pidFilesExpected.every((f) => existsSync(f)), "睡眠测试 Worker 未能成功派生孙进程");
    const recordedPids = pidFilesExpected.map((f) => Number(readFileSync(f, "utf8").trim()));
    assert.ok(recordedPids.every((p) => Number.isFinite(p) && p > 0));

    // 不传 name 直接批量中断全部运行中成员
    const intOut = await runCli(testEnv, ["interrupt", "--conversationId", convA]);
    assert.match(intOut.stdout, /已批量中断 2 个运行中成员/);
    await sleep(400);
    for (const p of recordedPids) {
      assert.equal(isPidAlive(p), false, `中断后残留进程 PID ${p} 仍存活`);
    }
    recordPass("边界4-批量中断进程树清理", `不传 name 批量中断 @sleeper1/@sleeper2，4 个子/孙进程 PID(${recordedPids.join(",")}) 全部清零`);

    // ---------------------------------------------------------
    // 边界 5：熔断 maxAutoWakes + Worker 执行报错提前唤醒 wait
    // ---------------------------------------------------------
    await runCli(testEnv, { action: "new", title: "Swarm-Fault", conversationId: convFork, workspaceRoot: envPaths.repoDir, maxAutoWakes: 0 });
    await runCli(testEnv, {
      action: "add",
      conversationId: convFork,
      name: "workerb",
      brief: "先待命",
      workspaceRoot: envPaths.repoDir,
    });
    await runCli(testEnv, { action: "wait", conversationId: convFork, timeoutSec: 15 });

    // 5A: 验证 Worker 互@达到上限(maxAutoWakes=0)时生成 @coordinator 并唤醒 wait
    await runCli(testEnv, {
      action: "add",
      conversationId: convFork,
      name: "workera",
      brief: "[TEST_RELAY_TO_B]",
      workspaceRoot: envPaths.repoDir,
    });
    const waitLimit = await runCli(testEnv, { action: "wait", conversationId: convFork, timeoutSec: 15 });
    const boardFault = await runCli(testEnv, ["board", "--conversationId", convFork, "--limit", "20"]);
    assert.match(boardFault.stdout, /@coordinator 已达到自动互@唤醒上限/);

    // 5B: 启动一个需跑 5 秒的伴随任务，同时启动 450ms 后崩溃的 crasher，验证 wait 不会被拖满 5s，而是收到 [执行异常] @coordinator 秒级提前唤醒
    await runCli(testEnv, {
      action: "add",
      conversationId: convFork,
      name: "companion",
      brief: "[TEST_SLEEP_5S]",
      workspaceRoot: envPaths.repoDir,
    });
    await runCli(testEnv, {
      action: "add",
      conversationId: convFork,
      name: "crasher",
      brief: "[TEST_ERROR]",
      workspaceRoot: envPaths.repoDir,
    });
    const tErrStart = Date.now();
    const waitErrOut = await runCli(testEnv, {
      action: "wait",
      conversationId: convFork,
      timeoutSec: 30,
      wakeOnCoordinator: true,
    });
    const errWakeElapsed = Date.now() - tErrStart;
    assert.ok(errWakeElapsed < 3500, `崩溃唤醒应早于伴随任务 5s 完成，实际耗时 ${errWakeElapsed}ms`);
    assert.match(waitErrOut.stdout, /\[执行异常\] @coordinator 成员 @crasher/);

    // 5C: 在 15s 去抖窗口内再添加第二个立即崩溃成员 crasher2，验证只静默记入看板而不重复带 @coordinator
    await runCli(testEnv, {
      action: "add",
      conversationId: convFork,
      name: "crasher2",
      brief: "[TEST_ERROR]",
      workspaceRoot: envPaths.repoDir,
    });
    let crasher2ErrorSeen = false;
    for (let i = 0; i < 25; i++) {
      const st = await runCli(testEnv, ["status", "--conversationId", convFork]);
      if (/@crasher2\s+\[error\]/.test(st.stdout)) {
        crasher2ErrorSeen = true;
        break;
      }
      await sleep(150);
    }
    assert.ok(crasher2ErrorSeen, "@crasher2 应在 3.75s 内进入 error 状态");
    const boardDebounce = await runCli(testEnv, ["board", "--conversationId", convFork, "--limit", "20"]);
    const crasher2Line = boardDebounce.stdout
      .split(/\r?\n/)
      .find((line) => line.includes("成员 @crasher2"));
    assert.ok(crasher2Line, "看板应记录 @crasher2 异常");
    assert.match(crasher2Line, /静默记录/);
    assert.ok(!crasher2Line.includes("@coordinator"), "15s 去抖窗口内第二条异常不应再带 @coordinator");

    await runCli(testEnv, ["interrupt", "--conversationId", convFork, "--name", "companion"]);

    // 查 crasher 原生 transcript.jsonl 确认包含 ERROR_MESSAGE 且以 GENERIC DONE 收尾不卡 Working
    const faultState = (await postAdmin(apiUrl, "app_get_state", { swarmId: (await postAdmin(apiUrl, "app_get_state", {})).structured.swarm.id })).structured;
    const faultSwarmJson = JSON.parse(readFileSync(join(envPaths.dataDir, "swarms", `${faultState.swarm.id}.json`), "utf8"));
    const crasherConvId = faultSwarmJson.workers.crasher.nativeConvId;
    const crasherTranscript = readFileSync(
      join(envPaths.appDataDir, "brain", crasherConvId, ".system_generated", "logs", "transcript.jsonl"),
      "utf8",
    )
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.ok(crasherTranscript.some((r) => r.type === "ERROR_MESSAGE"));
    const tail2 = crasherTranscript.slice(-2);
    assert.equal(tail2[0]?.tool_calls?.[0]?.name, "swarm_wait");
    assert.equal(tail2[1]?.type, "GENERIC");
    recordPass("边界5-熔断与报错提前唤醒", "互@熔断与 Worker 崩溃均带 @coordinator 提前唤醒 wait，原生面板不卡 Working");

    // ---------------------------------------------------------
    // 边界 6：Watchdog v2 进程静默 + 逻辑卡死 + 结案后静默
    // ---------------------------------------------------------
    // 在当前 Swarm-Fault（未结案且最后非看门狗消息为崩溃帖）等待超过 2s 观察逻辑卡死 Watchdog 是否唤醒
    await sleep(2600);
    const boardWatch1 = await runCli(testEnv, ["board", "--conversationId", convFork, "--limit", "30"]);
    assert.match(boardWatch1.stdout, /\[Watchdog\] @coordinator 蜂群当前全员空闲但尚未结案/);

    // 测试结案后不再触发 Watchdog
    await assert.rejects(runCli(testEnv,{action:"finish",conversationId:convFork,content:"Do not call a failed run done"}),/Failed or interrupted members/);
    await runCli(testEnv,{action:"closeout_stop",conversationId:convFork,content:"Fixture interruption"});
    const stoppedBoard = await runCli(testEnv,["board","--conversationId",convFork,"--limit","5"]);
    const finSeq = Number(stoppedBoard.stdout.match(/\[#(\d+)[^\n]*\[stopped\]/)?.[1]);
    assert.ok(finSeq > 0);
    await sleep(2500);
    const boardWatch2 = await runCli(testEnv, ["board", "--conversationId", convFork, "--limit", "30"]);
    const tailWatchMatch = [...boardWatch2.stdout.matchAll(/\[#(\d+)\s+[^\]]+\]\s+([^\n]+)/g)].filter(
      (m) => Number(m[1]) > finSeq,
    );
    assert.equal(tailWatchMatch.length, 0, "finish 结案后 Watchdog 应自动静默不继续发告警");

    // 进程静默告警测试
    await runCli(testEnv, {
      action: "add",
      conversationId: convFork,
      name: "silentw",
      brief: "[TEST_STALL]",
      workspaceRoot: envPaths.repoDir,
    });
    const waitStallRes = await runCli(testEnv, {
      action: "wait",
      conversationId: convFork,
      timeoutSec: 10,
      wakeOnCoordinator: true,
    });
    assert.match(waitStallRes.stdout, /\[Watchdog\] @coordinator 成员 @silentw 已连续/);
    await runCli(testEnv, ["interrupt", "--conversationId", convFork, "--name", "silentw"]);
    recordPass("边界6-Watchdog_v2巡检与静默", "逻辑卡死告警、finish 后自动静默、进程静默提前唤醒均实测通过");

    // ---------------------------------------------------------
    // 边界 7：Worktree share/branch 并发合并、二次合并幂等、冲突 3-way 与清晰报错
    // ---------------------------------------------------------
    await runCli(testEnv, { action: "new", title: "Swarm-WT", workspaceRoot: envPaths.repoDir });
    // 主工作区先有一个未提交文件修改，测试 share 复制过去
    writeFileSync(join(envPaths.repoDir, "uncommitted.txt"), "from-main\n", "utf8");

    await runCli(testEnv, {
      action: "add",
      name: "wt1",
      brief: "worktree 1",
      workspace: "share",
      workspaceRoot: envPaths.repoDir,
    });
    await runCli(testEnv, {
      action: "add",
      name: "wt2",
      brief: "worktree 2",
      workspace: "share",
      workspaceRoot: envPaths.repoDir,
    });
    await runCli(testEnv, { action: "wait", timeoutSec: 20 });

    const wtState = (await postAdmin(apiUrl, "app_get_state", {})).structured;
    const wt1Dir = wtState.workers.find((w) => w.name === "wt1").workspaceDir;
    const wt2Dir = wtState.workers.find((w) => w.name === "wt2").workspaceDir;
    assert.equal(existsSync(join(wt1Dir, "uncommitted.txt")), true, "share 模式应携带主工作区未提交文件");

    // wt1 修改 fileA.txt、新增 newA.txt、修改 shared.txt 顶部
    writeFileSync(join(wt1Dir, "fileA.txt"), "line1-wt1\nline2\n", "utf8");
    writeFileSync(join(wt1Dir, "newA.txt"), "brand-new-file\n", "utf8");
    writeFileSync(
      join(wt1Dir, "shared.txt"),
      "top-line-BY-WT1\nmid-1\nmid-2\nmid-3\nmid-4\nmid-5\nbottom-line\n",
      "utf8",
    );
    // wt2 修改 shared.txt 底部（非同一行）
    writeFileSync(
      join(wt2Dir, "shared.txt"),
      "top-line\nmid-1\nmid-2\nmid-3\nmid-4\nmid-5\nbottom-line-BY-WT2\n",
      "utf8",
    );

    const m1 = await runCli(testEnv, ["merge", "--name", "wt1"]);
    assert.match(m1.stdout, /合并到主工作区/);
    assert.equal(
      readFileSync(join(envPaths.repoDir, "newA.txt"), "utf8").replace(/\r\n/g, "\n"),
      "brand-new-file\n",
    );

    // 验证 wt1 二次重复合并幂等不崩溃且暂存区保持干净
    const m1Again = await runCli(testEnv, ["merge", "--name", "wt1"]);
    assert.match(m1Again.stdout, /跳过重复合并/);
    const wt1Cached = await runGit(wt1Dir, ["diff", "--cached", "--name-only"]);
    assert.equal(wt1Cached.stdout, "", "合并后 worktree 暂存区必须保持干净");

    // 合并 wt2（同文件不同行，触发 3way 或无缝应用）
    const m2 = await runCli(testEnv, ["merge", "--name", "wt2"]);
    assert.match(m2.stdout, /合并到主工作区/);
    const sharedMerged = readFileSync(join(envPaths.repoDir, "shared.txt"), "utf8");
    assert.match(sharedMerged, /top-line-BY-WT1/);
    assert.match(sharedMerged, /bottom-line-BY-WT2/);

    // 故意制造同位置硬冲突（wt2 再次改 top-line 与主工作区已有的 top-line-BY-WT1 冲突）
    writeFileSync(
      join(wt2Dir, "shared.txt"),
      "top-line-CONFLICT-WT2\nmid-1\nmid-2\nmid-3\nmid-4\nmid-5\nbottom-line-BY-WT2\n",
      "utf8",
    );
    let conflictErr = "";
    try {
      await runCli(testEnv, ["merge", "--name", "wt2"]);
    } catch (e) {
      conflictErr = e.message;
    }
    assert.match(conflictErr, /发生文件冲突|无法自动应用/);
    recordPass("边界7-Worktree合并与幂等冲突", "新增文件合并、二次合并幂等跳过、同文件异行合并、硬冲突中文报错全通过");

    // ---------------------------------------------------------
    // 边界 8：fork: "coordinator" + AGENTS.md 注入 + Screenshot 镜像 + 守护崩溃重启自愈
    // ---------------------------------------------------------
    await runCli(testEnv, { action: "new", title: "Swarm-Fork", conversationId: convA, workspaceRoot: envPaths.repoDir });
    await runCli(testEnv, {
      action: "add",
      conversationId: convA,
      name: "uiqa",
      fork: "coordinator",
      brief: `[TEST_SCREENSHOT] [SHOT_PATH:${envPaths.shotSrcPath}]`,
      workspaceRoot: envPaths.repoDir,
    });
    await runCli(testEnv, { action: "wait", conversationId: convA, timeoutSec: 20 });

    const forkUiState = (await postAdmin(apiUrl, "app_get_state", {})).structured;
    const forkSwarmFile = join(envPaths.dataDir, "swarms", `${forkUiState.swarm.id}.json`);
    const forkSwarmData = JSON.parse(readFileSync(forkSwarmFile, "utf8"));
    const uiqa = forkSwarmData.workers.uiqa;
    assert.match(uiqa.inheritedContext || "", /把视频改中文/, "fork: coordinator 应继承主对话内容");
    assert.match(uiqa.inheritedContext || "", /Test Repo Rules/, "应自动探测注入工作区 AGENTS.md");

    const mirroredShotDir = join(envPaths.appDataDir, "brain", uiqa.nativeConvId, "screenshots");
    assert.ok(
      existsSync(mirroredShotDir) && readdirSync(mirroredShotDir).some((f) => f.endsWith(".png")),
      "Screenshot 应自动镜像到官方 brain/<nativeConvId>/screenshots 目录",
    );

    // 模拟守护进程突然崩溃：关闭 daemon，手工把 uiqa.status 改为 working 落盘，再拉起新 daemon 验证自愈
    daemonChild.kill("SIGKILL");
    await sleep(400);
    forkSwarmData.workers.uiqa.status = "working";
    forkSwarmData.workers.uiqa.currentActivity = "模拟崩溃遗留 working";
    writeFileSync(forkSwarmFile, JSON.stringify(forkSwarmData, null, 2), "utf8");

    const statusRecovered = await runCli(testEnv, ["status"]);
    assert.match(statusRecovered.stdout, /stopped|守护进程重启/);
    const recoveredData = JSON.parse(readFileSync(forkSwarmFile, "utf8"));
    assert.equal(recoveredData.workers.uiqa.status, "stopped");
    const recoveredTranscript = readFileSync(
      join(envPaths.appDataDir, "brain", uiqa.nativeConvId, ".system_generated", "logs", "transcript.jsonl"),
      "utf8",
    )
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.equal(recoveredTranscript[recoveredTranscript.length - 1]?.type, "GENERIC");
    recordPass("边界8-Fork_截图镜像_崩溃自愈", "fork/AGENTS.md 注入、PNG 镜像及崩溃后状态/原生 transcript 拉齐全通过");

    // Boundary 9: use the actual daemon and worker MCP bridge, not a live provider.
    const convGate="dddddddd-4444-4444-8444-444444444444";
    const gateCli=(action, extra={})=>runCli(testEnv,{action,conversationId:convGate,...extra});
    await gateCli("new",{title:"Gate test",workspaceRoot:envPaths.repoDir});
    await gateCli("add",{name:"builder",role:"coder",brief:"Build fixture",workspace:"inherit"});
    await gateCli("add",{name:"checker",role:"reviewer",brief:"Wait for pinned fixture",workspace:"inherit"});
    await gateCli("wait",{timeoutSec:20});
    await assert.rejects(gateCli("finish",{content:"Do not fake done from worker idle"}),/No verified candidate/);
    const file=join(envPaths.repoDir,"fileA.txt");
    const sha256=createHash("sha256").update(readFileSync(file)).digest("hex");
    const acceptance={artifact:"fileA.txt",sha256,tasks:[{id:"text-qa",implementer:"builder",reviewer:"checker"}]};
    await assert.rejects(gateCli("closeout_prepare",{acceptance:{...acceptance,tasks:[{id:"text-qa",implementer:"builder",reviewer:"builder"}]}}),/independent active member/);
    await gateCli("closeout_prepare",{acceptance});
    await assert.rejects(gateCli("finish"),/text-qa: no independent evidence/);
    const review={taskId:"text-qa",revision:1,sha256,pass:true,evidence:"Read fixture and recorded output."};
    const report=async (data)=>{
      await gateCli("post",{content:"@checker [TEST_CLOSEOUT_REVIEW:"+Buffer.from(JSON.stringify(data)).toString("base64")+"]"});
      await gateCli("wait",{timeoutSec:20});
    };
    await report({...review,sha256:"a".repeat(64)});
    await assert.rejects(gateCli("finish"),/text-qa: no independent evidence/);
    await report({...review,pass:false});
    await assert.rejects(gateCli("finish"),/text-qa: failed independent review/);
    await report(review);
    assert.match((await gateCli("closeout_status")).stdout,/gate ready/);
    const original=readFileSync(file);
    writeFileSync(file,"changed candidate");
    await assert.rejects(gateCli("finish"),/Candidate file changed/);
    writeFileSync(file,original);
    assert.match((await gateCli("finish",{content:"Independent evidence verified."})).stdout,/\[done\]/);
    await gateCli("post",{content:"@builder one new rework"});
    await gateCli("wait",{timeoutSec:20});
    await report(review);
    await assert.rejects(gateCli("finish"),/text-qa: no independent evidence/);
    const stopped=await gateCli("closeout_stop",{content:"Preserve incomplete for restart."});
    assert.match(stopped.stdout,/Stopped incomplete/);
    const daemonV9=JSON.parse(readFileSync(daemonJsonPath,"utf8"));
    forceKillPid(daemonV9.pid); await sleep(500);
    assert.match((await gateCli("closeout_status")).stdout,/Closed incomplete; pin a candidate/);
    const history=(await gateCli("board",{limit:15})).stdout;
    assert.match(history,/\[stopped\] Incomplete/);
    assert.ok(history.lastIndexOf("[stopped]") > history.lastIndexOf("[done]"));
    recordPass("boundary9-closeout", "mock DSH → real stdio MCP worker → daemon; missing, self-review, wrong SHA, rejected verdict, changed artifact, rework and stopped/restart cases passed");

    // ---------------------------------------------------------
    // 边界 10（Issue #1 回归）：禁用 tool-agent-team + 全角/尾缀 @mention + wait_agent 自动抢占唤醒
    // ---------------------------------------------------------
    const convIssue1 = "eeeeeeee-5555-4555-8555-555555555555";
    await runCli(testEnv, {
      action: "new",
      title: "Swarm-Issue1",
      conversationId: convIssue1,
      workspaceRoot: envPaths.repoDir,
    });
    await runCli(testEnv, {
      action: "add",
      conversationId: convIssue1,
      name: "workerb",
      brief: "[TEST_WAIT_AGENT_STUCK]",
      workspaceRoot: envPaths.repoDir,
    });

    const latestApiJson = JSON.parse(readFileSync(daemonJsonPath, "utf8"));
    const liveApiUrl = latestApiJson.apiUrl;
    let issue1SwarmId = "";
    let sawWaitAgent = false;
    for (let i = 0; i < 40; i++) {
      const uiPayload = (await postAdmin(liveApiUrl, "app_get_state", {})).structured;
      issue1SwarmId = uiPayload.swarm.id;
      const wb = uiPayload.workers.find((w) => w.name === "workerb");
      if (wb && wb.status === "working" && /wait_agent/.test(wb.currentActivity || "")) {
        sawWaitAgent = true;
        break;
      }
      await sleep(100);
    }
    assert.ok(sawWaitAgent, "workerb 应进入 wait_agent 阻塞活动状态");

    const patchFile = join(envPaths.dataDir, "patches", issue1SwarmId, "workerb.patch.yml");
    const patchYaml = readFileSync(patchFile, "utf8");
    assert.match(patchYaml, /id:\s*tool-agent-team/);
    assert.match(patchYaml, /disabled:\s*true/);

    const tPreemptStart = Date.now();
    await runCli(testEnv, {
      action: "post",
      conversationId: convIssue1,
      content: "＠workerb-请处理 新改动已完成",
    });
    const waitPreempt = await runCli(testEnv, {
      action: "wait",
      conversationId: convIssue1,
      timeoutSec: 15,
    });
    const preemptElapsed = Date.now() - tPreemptStart;
    assert.ok(preemptElapsed < 5000, `wait_agent 抢占唤醒应在 5s 内完成，实际耗时 ${preemptElapsed}ms`);
    assert.match(waitPreempt.stdout, /已回到待命状态/);

    const issue1State = (await postAdmin(liveApiUrl, "app_get_state", { swarmId: issue1SwarmId, traceWorker: "workerb" })).structured;
    const wbAfter = issue1State.workers.find((w) => w.name === "workerb");
    assert.equal(wbAfter?.status, "waiting", "抢占唤醒完成后 workerb 应回到 waiting 而非 error");
    assert.ok(!wbAfter?.lastError, `workerb 不应产生错误: ${wbAfter?.lastError}`);
    const issue1Board = await runCli(testEnv, ["board", "--conversationId", convIssue1, "--limit", "20"]);
    assert.ok(!/\[执行异常\]/.test(issue1Board.stdout), "自动抢占 wait_agent 不应产生 [执行异常] 告警");
    assert.match(issue1Board.stdout, /\[done\] workerb 默认测试任务完成/);
    const issue1Json = JSON.parse(readFileSync(join(envPaths.dataDir, "swarms", `${issue1SwarmId}.json`), "utf8"));
    assert.ok(
      issue1Json.workers.workerb.liveTrace.some((t) => /阻塞在 wait_agent/.test(t.summary)),
      "liveTrace 应记录 wait_agent 自动抢占日志",
    );
    recordPass("边界10-Issue1_wait_agent抢占与mention解析", `禁用 tool-agent-team、全角＠与尾缀-解析、wait_agent 抢占唤醒在 ${preemptElapsed}ms 内完成`);

    // 读出新拉起的测试 daemon pid 以便 finally 清理
    try {
      const latestDaemon = JSON.parse(readFileSync(daemonJsonPath, "utf8"));
      if (latestDaemon.pid) forceKillPid(latestDaemon.pid);
    } catch {
      // ignore
    }

    console.log(`\n=== ALL ${results.length}/10 BOUNDARY TESTS PASSED ===`);
  } finally {
    if (daemonChild?.pid) forceKillPid(daemonChild.pid);
    try {
      const daemonJsonPath = join(envPaths.dataDir, "daemon.json");
      if (existsSync(daemonJsonPath)) {
        const d = JSON.parse(readFileSync(daemonJsonPath, "utf8"));
        if (d.pid) forceKillPid(d.pid);
      }
    } catch {
      // ignore
    }
  }
}

main().catch((err) => {
  console.error("BOUNDARY SUITE FAILED:", err);
  process.exit(1);
});
