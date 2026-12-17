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
    const { stdout } = await execFileAsync(cmd, ["dsh"], {
      timeout: 5000,
      windowsHide: true,
    });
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
      windowsHide: true,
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

function extractActivePromoBadges(rawPromos: unknown): string[] {
  if (!Array.isArray(rawPromos)) return [];
  const now = Date.now();
  const candidates: Array<{ label: string; isTier: boolean; priority: number }> = [];

  for (const item of rawPromos) {
    if (!item || typeof item !== "object") continue;
    const promo = item as Record<string, unknown>;
    const schedule =
      promo.schedule && typeof promo.schedule === "object"
        ? (promo.schedule as Record<string, unknown>)
        : undefined;
    if (schedule) {
      if (typeof schedule.validFrom === "number" && now < schedule.validFrom) {
        continue;
      }
      if (typeof schedule.validUntil === "number" && now > schedule.validUntil) {
        continue;
      }
    }
    const badge =
      promo.badge && typeof promo.badge === "object"
        ? (promo.badge as Record<string, unknown>)
        : undefined;
    const label = typeof badge?.label === "string" ? badge.label.trim() : "";
    if (!label) continue;
    const isTier = promo.source === "tier";
    const priority = typeof promo.priority === "number" ? promo.priority : 0;
    candidates.push({ label, isTier, priority });
  }

  candidates.sort((a, b) => {
    if (a.isTier !== b.isTier) return a.isTier ? -1 : 1;
    return b.priority - a.priority;
  });

  const out: string[] = [];
  for (const c of candidates) {
    if (!out.includes(c.label)) {
      out.push(c.label);
      if (out.length >= 2) break;
    }
  }
  return out;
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
      windowsHide: true,
    },
  );

  const entries = parseDshDumpYaml(stdout);

  let defaultProvider = "workbuddy";
  let defaultModel = "deepseek-v4.1-flash";
  let rawWorkbuddyConfig: Record<string, unknown> | undefined;
  const desktopPluginConfigs: Record<string, Record<string, unknown>> = {};
  const headlessPluginIds = new Set<string>();
  const conflictingTeamPluginIds = new Set<string>();
  const models: DshModelInfo[] = [];
  const seenIds = new Set<string>();

  for (const entry of entries) {
    if (entry.id) {
      headlessPluginIds.add(entry.id);
      if (
        entry.id === "tool-agent-team" ||
        entry.id === "agent-team" ||
        entry.name === "@deepseek-ai/dsh-experimental-tool-agent-team" ||
        entry.name === "@deepseek-ai/dsh-experimental-agent-team"
      ) {
        conflictingTeamPluginIds.add(entry.id);
      }
    }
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

  // 优先读取 desktop profile 的 provider 插件配置（WorkBuddy 与其他同名反代/自定义 provider）
  const desktopPatchPath = join(dshHome, "profiles", "desktop", "cordis.patch.yml");
  const isProviderPlugin = (id: string, cfg: Record<string, unknown>): boolean => {
    if (id === "llm-pi-ai" || id.startsWith("dsh-connect-")) return true;
    return (
      "providers" in cfg ||
      "baseUrl" in cfg ||
      "apiKey" in cfg ||
      Array.isArray(cfg.models)
    );
  };

  if (existsSync(desktopPatchPath)) {
    try {
      const desktopEntries = parseDshDumpYaml(readFileSync(desktopPatchPath, "utf8"));
      for (const entry of desktopEntries) {
        if (!entry.id || !entry.config) continue;
        if (entry.id === "dsh-connect-workbuddy") {
          rawWorkbuddyConfig = structuredClone(entry.config);
        } else if (
          headlessPluginIds.has(entry.id) &&
          isProviderPlugin(entry.id, entry.config)
        ) {
          desktopPluginConfigs[entry.id] = structuredClone(entry.config);
        }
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
            imageModelIds?: string[];
            imageSelectionExplicit?: boolean;
            contextBudgets?: Record<string, number>;
            defaultThinkingEfforts?: Record<string, string>;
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
        const imageSet = new Set(region.imageModelIds ?? []);
        const imageExplicit = region.imageSelectionExplicit === true;
        const budgets = region.contextBudgets ?? {};
        const efforts = region.defaultThinkingEfforts ?? {};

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
          const supportsImages =
            typeof rawModel.supportsImages === "boolean"
              ? rawModel.supportsImages
              : undefined;
          const imageEnabled = imageExplicit
            ? imageSet.has(rawId)
            : imageSet.has(rawId) || supportsImages === true;
          const reasoning = rawModel.reasoning as
            | { defaultEffort?: unknown }
            | undefined;
          const defaultThinkingEffort =
            typeof efforts[rawId] === "string" && efforts[rawId].trim()
              ? efforts[rawId].trim()
              : typeof reasoning?.defaultEffort === "string"
                ? reasoning.defaultEffort
                : undefined;
          const contextWindow =
            typeof rawModel.contextWindow === "number"
              ? rawModel.contextWindow
              : undefined;
          const contextBudget =
            typeof budgets[rawId] === "number" ? budgets[rawId] : contextWindow;
          const badges = extractActivePromoBadges(rawModel.promos);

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
            contextWindow,
            contextBudget,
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
            supportsImages,
            imageEnabled,
            defaultThinkingEffort,
            supportsToolCall:
              typeof rawModel.supportsToolCall === "boolean"
                ? rawModel.supportsToolCall
                : undefined,
            badges: badges.length > 0 ? badges : undefined,
          });
        }
      }
    }
  }

  // 通用扫描：收集 headless/desktop 中其他第三方反代插件或 llm-pi-ai 自定义模型
  const collectGenericModels = (pluginId: string, cfg: Record<string, unknown>) => {
    const pushRaw = (providerName: string, item: unknown) => {
      if (typeof item === "string" && item.trim()) {
        const rawId = item.trim();
        const uniqueId = seenIds.has(rawId) ? `${providerName}/${rawId}` : rawId;
        if (seenIds.has(uniqueId)) return;
        seenIds.add(uniqueId);
        models.push({
          id: uniqueId,
          modelId: rawId,
          name: `${rawId} [${providerName}]`,
          provider: providerName,
          enabled: true,
        });
        return;
      }
      if (!item || typeof item !== "object") return;
      const rec = item as Record<string, unknown>;
      const rawId = typeof rec.id === "string" ? rec.id.trim() : "";
      if (!rawId) return;
      const prov =
        typeof rec.provider === "string" && rec.provider.trim()
          ? rec.provider.trim()
          : providerName;
      const uniqueId = seenIds.has(rawId) ? `${prov}/${rawId}` : rawId;
      if (seenIds.has(uniqueId)) return;
      seenIds.add(uniqueId);
      const supportsImages =
        typeof rec.supportsImages === "boolean"
          ? rec.supportsImages
          : Array.isArray(rec.input)
            ? rec.input.includes("image")
            : undefined;
      models.push({
        id: uniqueId,
        modelId: rawId,
        name:
          typeof rec.name === "string" && rec.name.trim()
            ? rec.name.trim()
            : `${rawId} [${prov}]`,
        provider: prov,
        enabled: true,
        contextWindow:
          typeof rec.contextWindow === "number" ? rec.contextWindow : undefined,
        contextBudget:
          typeof rec.contextWindow === "number" ? rec.contextWindow : undefined,
        supportsImages,
        imageEnabled: supportsImages,
      });
    };

    const baseProvider =
      typeof cfg.provider === "string" && cfg.provider.trim()
        ? cfg.provider.trim()
        : pluginId.replace(/^dsh-connect-/, "");
    if (Array.isArray(cfg.models)) {
      for (const item of cfg.models) pushRaw(baseProvider, item);
    }
    if (cfg.providers && typeof cfg.providers === "object") {
      for (const [provKey, provVal] of Object.entries(
        cfg.providers as Record<string, unknown>,
      )) {
        if (provVal && typeof provVal === "object") {
          const provRec = provVal as Record<string, unknown>;
          if (Array.isArray(provRec.models)) {
            for (const item of provRec.models) pushRaw(provKey, item);
          }
        }
      }
    }
  };

  for (const entry of entries) {
    if (!entry.id || !entry.config || entry.id === "dsh-connect-workbuddy") continue;
    if (isProviderPlugin(entry.id, entry.config)) {
      collectGenericModels(entry.id, entry.config);
    }
  }
  for (const [pluginId, cfg] of Object.entries(desktopPluginConfigs)) {
    collectGenericModels(pluginId, cfg);
  }

  // 如果默认模型未在 catalog 中出现，补一条兜底项
  if (!seenIds.has(defaultModel)) {
    models.unshift({
      id: defaultModel,
      modelId: defaultModel,
      name: defaultModel,
      provider: defaultProvider,
      enabled: true,
    });
  }

  // 将已启用的常用模型排在前面，并按名称排序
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
    desktopPluginConfigs:
      Object.keys(desktopPluginConfigs).length > 0 ? desktopPluginConfigs : undefined,
    conflictingTeamPluginIds:
      conflictingTeamPluginIds.size > 0 ? [...conflictingTeamPluginIds] : undefined,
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
  const trimmed = requestedModel.trim();
  const needle = trimmed.toLowerCase();
  const matched = catalog.models.find(
    (m) =>
      m.id.toLowerCase() === needle ||
      `${m.provider}/${m.modelId ?? m.id}`.toLowerCase() === needle ||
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
      model: trimmed.slice("workbuddy-global:".length),
    };
  }
  // 通用支持 `provider/model` 格式（例如 openai/gpt-5、deepseek/deepseek-reasoner）
  const slashIdx = trimmed.indexOf("/");
  if (!requestedProvider && slashIdx > 0 && slashIdx < trimmed.length - 1) {
    return {
      provider: trimmed.slice(0, slashIdx),
      model: trimmed.slice(slashIdx + 1),
    };
  }
  return {
    provider: requestedProvider ?? catalog.defaultProvider,
    model: trimmed,
  };
}
