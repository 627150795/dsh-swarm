import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { DAEMON_INFO_PATH, resolveDistFile } from "./paths.js";

interface DaemonInfo {
  pid?: number;
  apiUrl?: string;
}

export async function getLiveDaemonUrl(): Promise<string | null> {
  if (!existsSync(DAEMON_INFO_PATH)) return null;
  let info: DaemonInfo;
  try {
    info = JSON.parse(readFileSync(DAEMON_INFO_PATH, "utf8")) as DaemonInfo;
  } catch {
    return null;
  }
  if (!info.apiUrl) return null;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    const res = await fetch(`${info.apiUrl}/internal/health`, {
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = (await res.json()) as { ok?: boolean; apiUrl?: string };
    return data.ok ? (data.apiUrl ?? info.apiUrl) : null;
  } catch {
    return null;
  }
}

export function resolveMcpServerPath(): string {
  return resolveDistFile("mcp-server.mjs");
}

export async function ensureDaemonRunning(): Promise<string> {
  const existing = await getLiveDaemonUrl();
  if (existing) return existing;

  const mcpServerPath = resolveMcpServerPath();
  const child = spawn(process.execPath, [mcpServerPath, "--daemon"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    const url = await getLiveDaemonUrl();
    if (url) return url;
  }
  throw new Error("启动 DSH 蜂群后台守护进程超时");
}

export async function execViaDaemon(
  apiUrl: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<{ text: string; structured: Record<string, unknown> }> {
  const payload = JSON.stringify({ tool, args });
  const target = new URL("/internal/admin/exec", apiUrl);

  const { statusCode, text } = await new Promise<{ statusCode: number; text: string }>(
    (resolveReq, rejectReq) => {
      const req = httpRequest(
        {
          hostname: target.hostname,
          port: target.port,
          path: target.pathname + target.search,
          method: "POST",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Length": Buffer.byteLength(payload, "utf8"),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(c as Buffer));
          res.on("end", () => {
            resolveReq({
              statusCode: res.statusCode ?? 0,
              text: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      // 显式关闭 socket 超时，规避 undici fetch 默认 300s headersTimeout 导致长 wait 报错
      req.setTimeout(0);
      req.on("error", rejectReq);
      req.write(payload);
      req.end();
    },
  );

  let parsed: {
    ok?: boolean;
    text?: string;
    structured?: Record<string, unknown>;
    error?: string;
  };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    throw new Error(`守护进程返回无效 JSON (${statusCode}): ${text}`);
  }
  if (statusCode < 200 || statusCode >= 300 || parsed.ok === false) {
    throw new Error(parsed.error ?? `守护进程执行失败 (${statusCode})`);
  }
  return {
    text: parsed.text ?? "ok",
    structured: parsed.structured ?? {},
  };
}
