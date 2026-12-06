import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function tryRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

/**
 * 解析插件真实根目录（自动穿透目录联接/软链接）。
 */
export function resolvePluginRoot(): string {
  const override = process.env.DSH_SWARM_ROOT?.trim();
  if (override && existsSync(override)) {
    return tryRealpath(override);
  }

  const thisDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    thisDir,
    join(thisDir, ".."),
    join(thisDir, "..", ".."),
  ];
  for (const cand of candidates) {
    if (
      existsSync(join(cand, "plugin.json")) ||
      existsSync(join(cand, "package.json"))
    ) {
      return tryRealpath(cand);
    }
  }

  return tryRealpath(join(thisDir, ".."));
}

/**
 * 解析运行时数据目录（默认放在插件根目录下的 data）。
 */
export function resolveDataRoot(): string {
  const override = process.env.DSH_SWARM_DATA_DIR?.trim();
  if (override) {
    return resolve(override);
  }
  return join(resolvePluginRoot(), "data");
}

export const PLUGIN_ROOT = resolvePluginRoot();
export const DATA_ROOT = resolveDataRoot();
export const SWARMS_DIR = join(DATA_ROOT, "swarms");
export const ACTIVE_POINTER_PATH = join(DATA_ROOT, "active-swarm.json");
export const MODEL_POLICY_PATH = join(DATA_ROOT, "model-policy.json");
export const PATCHES_ROOT = join(DATA_ROOT, "patches");
export const DAEMON_INFO_PATH = join(DATA_ROOT, "daemon.json");
export const WORKTREES_ROOT = join(DATA_ROOT, "worktrees");

/**
 * 解析 dist 目录中的打包产物绝对路径。
 */
export function resolveDistFile(filename: string): string {
  const thisDir = tryRealpath(dirname(fileURLToPath(import.meta.url)));
  const candidates = [
    join(thisDir, filename),
    join(thisDir, "..", "..", "dist", filename),
    join(PLUGIN_ROOT, "dist", filename),
  ];
  for (const cand of candidates) {
    if (existsSync(cand)) {
      return resolve(cand);
    }
  }
  return resolve(candidates[2]);
}
