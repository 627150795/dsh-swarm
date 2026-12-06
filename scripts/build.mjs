import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");

async function main() {
  mkdirSync(DIST, { recursive: true });

  // 1. 打包 Antigravity 主 MCP Server（同时支持 --daemon 常驻模式）
  await build({
    entryPoints: [join(ROOT, "src/server/index.ts")],
    outfile: join(DIST, "mcp-server.mjs"),
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    packages: "external",
    sourcemap: false,
  });

  // 2. 打包 CLI 入口（与 MCP Server 共享同一守护进程）
  await build({
    entryPoints: [join(ROOT, "src/cli/cli.ts")],
    outfile: join(DIST, "cli.mjs"),
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    packages: "external",
    sourcemap: false,
  });

  // 3. 打包 Worker 侧极简看板 MCP 桥接（纯 Node 内置依赖，单文件零外部包）
  await build({
    entryPoints: [join(ROOT, "src/worker/worker-board-mcp.ts")],
    outfile: join(DIST, "worker-board-mcp.mjs"),
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    sourcemap: false,
  });

  // 4. 打包单文件自包含 MCP App HTML（内联 JS 与 CSS）
  const uiJsResult = await build({
    entryPoints: [join(ROOT, "src/ui/main.ts")],
    bundle: true,
    write: false,
    platform: "browser",
    target: "es2022",
    format: "iife",
    minify: true,
  });

  const uiJs = uiJsResult.outputFiles[0].text;
  const uiCss = readFileSync(join(ROOT, "src/ui/styles.css"), "utf8");
  const templateHtml = readFileSync(join(ROOT, "src/ui/index.html"), "utf8");

  // 防止 JS 中出现 </script> 提前闭合标签
  const safeJs = uiJs.replace(/<\/script>/gi, "<\\/script>");
  const finalHtml = templateHtml
    .replace("/*__INLINE_CSS__*/", () => uiCss)
    .replace("/*__INLINE_JS__*/", () => safeJs);

  const outHtmlPath = join(DIST, "app.html");
  writeFileSync(outHtmlPath, finalHtml, "utf8");

  const sizeKb = (Buffer.byteLength(finalHtml, "utf8") / 1024).toFixed(1);
  console.log(
    `Build complete: dist/mcp-server.mjs, dist/cli.mjs, dist/worker-board-mcp.mjs, dist/app.html (${sizeKb} KB)`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
