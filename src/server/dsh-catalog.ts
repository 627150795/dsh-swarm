import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import yaml from "js-yaml";
import type { DshCatalog, DshModelInfo } from "./types.js";

const execFileAsync = promisify(execFile);

const JS_TAG = new yaml.Type("tag:yaml.org,2002:js/function", {
  kind: "scalar",
  construct: (data: string) => data,
});

// dsh --dump-config 包含自定义 `!!js` 标签，这里用显式 schema 忽略求值直接保留字符串
const CUSTOM_JS_TYPE = new yaml.Type("!!js", {
  kind: "scalar",
  construct: (data: string) => data,
});

const DSH_YAML_SCHEMA = yaml.DEFAULT_SCHEMA.extend([CUSTOM_JS_TYPE, JS_TAG]);

let cachedCatalog: DshCatalog | null = null;

export function resolveDshHome(): string {
  if (process.env.DSH_HOME && existsSync(process.env.DSH_HOME)) {
    return resolve(process.env.DSH_HOME);
  }
  return resolve(join(homedir(), ".dsh"));
}

export async function resolveDshBinPath(): Promise<string> {
  if (process.env.DSH_BIN_JS && existsSync(process.env.DSH_BIN_JS)) {
    return resolve(process.env.DSH_BIN_JS);
  }

  // 1. 尝试从 PATH 中寻找 dsh 可执行文件定位其同级 node_modules/@deepseek-ai/dsh/lib/bin.js
  try {
    const cmd = process.platform === "win32" ? "where.exe" : "which";
    const { stdout } = await execFileAsync(cmd, ["dsh"], { timeout: 5000 });
    const firstLine = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    if (firstLine) {
      const binDir = dirname(firstLine);
      const candidates = [
        join(binDir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
        join(binDir, "..", "lib", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          return resolve(candidate);
        }
      }
    }
  } catch {
    // 忽略 lookup 失败，继续后续探测
  }

  // 2. 尝试与当前 Node 可执行文件同级的全局 node_modules 目录（兼容 WinGet / nvm / Volta）
  const nodeBinDir = dirname(process.execPath);
  const nodeSiblingCandidates = [
    join(nodeBinDir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
    join(nodeBinDir, "..", "lib", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
  ];
  for (const candidate of nodeSiblingCandidates) {
    if (existsSync(candidate)) {
      return resolve(candidate);
    }
  }

  // 3. 兜底通过 npm root -g 查询全局包目录
  try {
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    const { stdout } = await execFileAsync(npmCmd, ["root", "-g"], {
      timeout: 5000,
      shell: process.platform === "win32",
    });
    const globalRoot = stdout.trim();
    if (globalRoot) {
      const candidate = join(globalRoot, "@deepseek-ai", "dsh", "lib", "bin.js");
      if (existsSync(candidate)) {
        return resolve(candidate);
      }
    }
  } catch {
    // 忽略 npm root 查询失败
  }

  throw new Error(
    "无法找到本机 @deepseek-ai/dsh/lib/bin.js，请确认已全局安装 @deepseek-ai/dsh 或设置环境变量 DSH_BIN_JS",
  );
}

interface ConfigPluginEntry {
  id?: string;
  name?: string;
  config?: Record<string, unknown>;
}

function parseDshDumpYaml(rawText: string): ConfigPluginEntry[] {
  const cleaned = rawText
    .split(/\r?\n/)
    .map((line) => line.replace(/!!js\s+/g, " "))
    .join("\n");
  const parsed = yaml.load(cleaned, { schema: DSH_YAML_SCHEMA });
  return Array.isArray(parsed) ? (parsed as ConfigPluginEntry[]) : [];
}

export async function loadDshCatalog(forceRefresh = false): Promise<DshCatalog> {
  if (cachedCatalog && !forceRefresh && Date.now() - cachedCatalog.refreshedAt < 60_000) {
    return cachedCatalog;
  }

  const dshBinPath = await resolveDshBinPath();
  const dshHome = resolveDshHome();

  const { stdout } = await execFileAsync(
    process.execPath,
    [dshBinPath, "--profile", "headless", "--dump-config"],
    {
      env: {
        ...process.env,
        DSH_HOME: dshHome,
      },
      maxBuffer: 8 * 1024 * 1024,
      timeout: 20_000,
    },
  );

  const entries = parseDshDumpYaml(stdout);

  let defaultProvider = "workbuddy";
  let defaultModel = "deepseek-v4.1-flash";
  let rawWorkbuddyConfig: Record<string, unknown> | undefined;
  const models: DshModelInfo[] = [];
  const seenIds = new Set<string>();

  for (const entry of entries) {
    if (entry.id === "agent-default-model" && entry.config) {
      if (typeof entry.config.provider === "string") {
        defaultProvider = entry.config.provider;
      }
      if (typeof entry.config.model === "string") {
        defaultModel = entry.config.model;
      }
    }

    if (entry.id === "dsh-connect-workbuddy" && entry.config) {
      rawWorkbuddyConfig = structuredClone(entry.config);
    }
  }

  // 优先读取 desktop profile 的 dsh-connect-workbuddy 配置（包含最新登录账号、账号池与双区模型目录）
  const desktopPatchPath = join(dshHome, "profiles", "desktop", "cordis.patch.yml");
  if (existsSync(desktopPatchPath)) {
    try {
      const desktopEntries = parseDshDumpYaml(readFileSync(desktopPatchPath, "utf8"));
      const desktopWb = desktopEntries.find(
        (e) => e.id === "dsh-connect-workbuddy" && e.config,
      );
      if (desktopWb?.config) {
        rawWorkbuddyConfig = structuredClone(desktopWb.config);
      }
    } catch {
      // 解析失败时回退 headless 自带配置
    }
  }

  if (rawWorkbuddyConfig) {
    const regions = rawWorkbuddyConfig.regions as
      | Record<
          string,
          {
            enabled?: boolean;
            lastCatalog?: Array<Record<string, unknown>>;
            enabledModelIds?: string[];
          }
        >
      | undefined;
    if (regions) {
      for (const regionKey of ["cn", "global", ...Object.keys(regions)]) {
        const region = regions[regionKey];
        if (!region || region.enabled === false) continue;
        const providerName =
          regionKey === "global" ? "workbuddy-global" : "workbuddy";
        const enabledSet = new Set(region.enabledModelIds ?? []);
        for (const rawModel of region.lastCatalog ?? []) {
          const rawId = typeof rawModel.id === "string" ? rawModel.id : "";
          if (!rawId) continue;
          const uniqueId =
            regionKey === "global" && seenIds.has(rawId)
              ? `workbuddy-global:${rawId}`
              : rawId;
          if (seenIds.has(uniqueId)) continue;
          seenIds.add(uniqueId);
          const baseName =
            typeof rawModel.name === "string" ? rawModel.name : rawId;
          models.push({
            id: uniqueId,
            modelId: rawId,
            name: regionKey === "global" ? `${baseName} [Global]` : baseName,
            provider: providerName,
            enabled: enabledSet.has(rawId),
            creditMultiplier:
              typeof rawModel.creditMultiplier === "number"
                ? rawModel.creditMultiplier
                : undefined,
            contextWindow:
              typeof rawModel.contextWindow === "number"
                ? rawModel.contextWindow
                : undefined,
            maxTokens:
              typeof rawModel.maxTokens === "number" ? rawModel.maxTokens : undefined,
            descriptionZh:
              typeof rawModel.descriptionZh === "string"
                ? rawModel.descriptionZh
                : undefined,
            descriptionEn:
              typeof rawModel.descriptionEn === "string"
                ? rawModel.descriptionEn
                : undefined,
            supportsImages:
              typeof rawModel.supportsImages === "boolean"
                ? rawModel.supportsImages
                : undefined,
            supportsToolCall:
              typeof rawModel.supportsToolCall === "boolean"
                ? rawModel.supportsToolCall
                : undefined,
          });
        }
      }
    }
  }

  // 如果默认模型未在 catalog 中出现，补一条兜底项
  if (!seenIds.has(defaultModel)) {
    models.unshift({
      id: defaultModel,
      name: defaultModel,
      provider: defaultProvider,
      enabled: true,
    });
  }

  // 将已启用的常用模型排在前面，并按 creditMultiplier / 名称排序
  models.sort((a, b) => {
    if (a.id === defaultModel) return -1;
    if (b.id === defaultModel) return 1;
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  cachedCatalog = {
    dshBinPath,
    dshHome,
    defaultProvider,
    defaultModel,
    models,
    rawWorkbuddyConfig,
    refreshedAt: Date.now(),
  };

  return cachedCatalog;
}

export function resolveModelSelection(
  catalog: DshCatalog,
  requestedModel?: string,
  requestedProvider?: string,
): { provider: string; model: string } {
  if (!requestedModel || !requestedModel.trim()) {
    return {
      provider: requestedProvider ?? catalog.defaultProvider,
      model: catalog.defaultModel,
    };
  }
  const needle = requestedModel.trim().toLowerCase();
  const matched = catalog.models.find(
    (m) =>
      m.id.toLowerCase() === needle ||
      (m.modelId && m.modelId.toLowerCase() === needle) ||
      m.name.toLowerCase() === needle,
  );
  if (matched) {
    return {
      provider: requestedProvider ?? matched.provider,
      model: matched.modelId ?? matched.id,
    };
  }
  if (needle.startsWith("workbuddy-global:")) {
    return {
      provider: requestedProvider ?? "workbuddy-global",
      model: requestedModel.trim().slice("workbuddy-global:".length),
    };
  }
  return {
    provider: requestedProvider ?? catalog.defaultProvider,
    model: requestedModel.trim(),
  };
}
