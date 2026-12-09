import { readFileSync } from "node:fs";
import { ensureDaemonRunning, execViaDaemon } from "../server/daemon-client.js";

const cleanJson = (s: string): string => s.replace(/^\uFEFF+/, "").trim();

function parseInputArgs(argv: string[]): Record<string, unknown> {
  const fromFileIdx = argv.indexOf("--from-file");
  if (fromFileIdx >= 0 && argv[fromFileIdx + 1]) {
    const raw = readFileSync(argv[fromFileIdx + 1], "utf8");
    return JSON.parse(cleanJson(raw)) as Record<string, unknown>;
  }

  const first = argv[0];
  if (!first) {
    return { action: "status" };
  }
  if (first === "-") {
    const raw = readFileSync(0, "utf8");
    return JSON.parse(cleanJson(raw)) as Record<string, unknown>;
  }
  if (cleanJson(first).startsWith("{")) {
    return JSON.parse(cleanJson(first)) as Record<string, unknown>;
  }

  // 支持简写位置参数或全 flag 参数：cli.mjs <action> [--key value ...] 或 cli.mjs --action <action> ...
  const out: Record<string, unknown> = first.startsWith("--") ? {} : { action: first };
  const startIdx = first.startsWith("--") ? 0 : 1;
  for (let i = startIdx; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const eqIdx = token.indexOf("=");
    let key: string;
    let val: string | undefined;
    if (eqIdx > 2) {
      key = token.slice(2, eqIdx);
      val = token.slice(eqIdx + 1);
    } else {
      key = token.slice(2);
      val = argv[i + 1];
      if (val !== undefined) i += 1;
    }
    if (val === undefined) continue;
    if (key === "n" || key === "timeoutSec" || key === "maxAutoWakes" || key === "limit") {
      out[key] = Number(val);
    } else if (key === "overridePolicy" || key === "wakeOnCoordinator") {
      out[key] = val === "true";
    } else if (
      key === "tasks" ||
      key === "plan" ||
      key === "roleModels" ||
      key === "contextFiles" || key === "acceptance"
    ) {
      out[key] = JSON.parse(cleanJson(val));
    } else {
      out[key] = val;
    }
  }
  if (!out.action) {
    out.action = "status";
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseInputArgs(process.argv.slice(2));
  const apiUrl = await ensureDaemonRunning();
  const result = await execViaDaemon(apiUrl, "dsh_swarm", args);
  process.stdout.write(`${result.text}\n`);
}

main().catch((err) => {
  process.stderr.write(
    `dsh-swarm cli error: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
