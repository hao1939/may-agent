import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelWithApiKey } from "../lib/manager-utils.js";
import legacyPreV7Models from "./legacy-pre-v7-models.json" with { type: "json" };

export type ModelWithFallback = ModelWithApiKey & {
  /** Independent model route used when the primary provider credential is unavailable. */
  fallbackModel?: ModelWithApiKey;
};

export type ModelRegistry = Record<string, ModelWithFallback>;

export type ModelCostJson = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tiers?: Array<{
    inputTokensAbove: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  }>;
};

export type ModelJsonEntry = {
  id: string;
  name?: string;
  api?: Api;
  baseUrl?: string;
  reasoning?: boolean;
  input?: Array<"text" | "image">;
  contextWindow?: number;
  maxTokens?: number;
  cost?: ModelCostJson | null;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  thinkingLevelMap?: Record<string, string | null | undefined>;
  inputLimits?: Record<string, unknown>;
  promptCache?: Record<string, unknown>;
  samplingParams?: Record<string, unknown>;
  /** Optional configured model ID used when the primary provider credential is unavailable. */
  fallback?: string;
};

export type ProviderJsonEntry = {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  api?: Api;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  inputLimits?: Record<string, unknown>;
  models?: ModelJsonEntry[];
};

/** Pi-style declarative models.json schema (`providers.<id>.models[]`). */
export type ModelsJsonConfig = {
  providers: Record<string, ProviderJsonEntry>;
};

export type CreateModelRegistryOptions = {
  /** Explicit path to a pi-style models.json file. */
  modelsFile?: string;
  /** Shared definition root containing `models.json`. */
  sharedRoot?: string;
  /** Optional installation root for resolving pinned pre-v7 Git sourceCommit catalogs. */
  projectRoot?: string;
  /** Inline pi-style config (useful for isolated tests without temporary files). */
  config?: ModelsJsonConfig;
};

const UNPRICED_COST = {
  input: Number.NaN,
  output: Number.NaN,
  cacheRead: Number.NaN,
  cacheWrite: Number.NaN,
} as const;

function resolveProviderEndpoint(
  providerId: string,
  provider: ProviderJsonEntry,
  env: NodeJS.ProcessEnv,
  defaultBaseUrl: string,
  defaultApiKey: string,
): { baseUrl: string; apiKey: string } | null {
  const resolveToken = (
    raw: string | undefined,
    fallback: string,
  ): { value: string; fromCustomEnv?: string; missingCustomEnv?: string } => {
    if (!raw) return { value: fallback };
    const trimmed = raw.trim();
    if (!trimmed.startsWith("$")) return { value: trimmed };
    const varName = trimmed.slice(1);
    if (varName === "MODEL_BASE_URL") return { value: defaultBaseUrl };
    if (varName === "MODEL_API_KEY") return { value: defaultApiKey };
    const actual = env[varName]?.trim();
    return actual ? { value: actual, fromCustomEnv: varName } : { value: "", missingCustomEnv: varName };
  };

  const resolvedUrl = resolveToken(provider.baseUrl, defaultBaseUrl);
  // Never inherit the default MODEL_API_KEY onto an independent external baseUrl that omitted apiKey.
  const usesDefaultEndpoint =
    !provider.baseUrl || provider.baseUrl.trim() === "$MODEL_BASE_URL" || resolvedUrl.value === defaultBaseUrl;
  const resolvedKey = resolveToken(provider.apiKey, usesDefaultEndpoint ? defaultApiKey : "not-needed");
  if (resolvedUrl.missingCustomEnv || resolvedKey.missingCustomEnv) {
    if (resolvedUrl.fromCustomEnv || resolvedKey.fromCustomEnv) {
      const label = provider.name ?? providerId;
      const reqVars = [provider.baseUrl, provider.apiKey]
        .filter((v): v is string => Boolean(v?.startsWith("$")))
        .map((v) => v.slice(1));
      throw new Error(`${label} model configuration requires both ${reqVars.join(" and ")}`);
    }
    return null;
  }
  return { baseUrl: resolvedUrl.value, apiKey: resolvedKey.value };
}

export function applyModelsJsonConfig(
  registry: ModelRegistry,
  config: ModelsJsonConfig,
  env: NodeJS.ProcessEnv,
): Array<[string, string]> {
  const defaultBaseUrl = env.MODEL_BASE_URL || "http://localhost:4000";
  const defaultApiKey = env.MODEL_API_KEY || "not-needed";
  const pendingFallbacks: Array<[string, string]> = [];

  if (!config || typeof config !== "object" || !config.providers || typeof config.providers !== "object") {
    throw new Error("models.json requires a top-level 'providers' object");
  }

  for (const [providerId, provider] of Object.entries(config.providers)) {
    if (!provider || typeof provider !== "object") continue;
    const endpoint = resolveProviderEndpoint(providerId, provider, env, defaultBaseUrl, defaultApiKey);
    if (!endpoint) continue;
    const providerApi: Api = (provider.api ?? "openai-responses") as Api;

    for (const entry of provider.models ?? []) {
      const id = entry?.id?.trim();
      if (!id) throw new Error(`Provider '${providerId}' in models.json contains a model without a non-empty 'id'`);
      if (
        entry.contextWindow !== undefined &&
        (typeof entry.contextWindow !== "number" || !Number.isSafeInteger(entry.contextWindow) || entry.contextWindow <= 0)
      ) {
        throw new Error(`Model '${providerId}/${id}' in models.json requires a positive integer contextWindow`);
      }
      if (
        entry.maxTokens !== undefined &&
        (typeof entry.maxTokens !== "number" || !Number.isSafeInteger(entry.maxTokens) || entry.maxTokens <= 0)
      ) {
        throw new Error(`Model '${providerId}/${id}' in models.json requires a positive integer maxTokens`);
      }
      const api = (entry.api ?? providerApi) as Api;
      const cost = entry.cost && entry.cost !== null ? entry.cost : { ...UNPRICED_COST };
      const mergedCompat = {
        ...(api === "openai-responses" ? { supportsStrictMode: true } : {}),
        ...provider.compat,
        ...entry.compat,
      };
      const mergedHeaders =
        provider.headers || entry.headers ? { ...(provider.headers ?? {}), ...(entry.headers ?? {}) } : undefined;
      const mergedLimits = entry.inputLimits ?? provider.inputLimits;
      const entryUrl = entry.baseUrl
        ? resolveProviderEndpoint(providerId, { baseUrl: entry.baseUrl }, env, defaultBaseUrl, defaultApiKey)?.baseUrl ??
          endpoint.baseUrl
        : endpoint.baseUrl;
      const entryApiKey =
        entryUrl !== endpoint.baseUrl && !provider.apiKey ? "not-needed" : endpoint.apiKey;

      registry[id] = {
        id,
        name: entry.name ?? id,
        api,
        provider: providerId as Model<Api>["provider"],
        reasoning: entry.reasoning ?? true,
        input: entry.input ?? ["text", "image"],
        contextWindow: entry.contextWindow ?? 200_000,
        maxTokens: entry.maxTokens ?? 65_536,
        cost,
        ...(mergedHeaders ? { headers: mergedHeaders } : {}),
        ...(Object.keys(mergedCompat).length > 0 ? { compat: mergedCompat as Model<Api>["compat"] } : {}),
        ...(entry.thinkingLevelMap ? { thinkingLevelMap: entry.thinkingLevelMap as never } : {}),
        ...(mergedLimits ? { inputLimits: mergedLimits as never } : {}),
        ...(entry.promptCache ? { promptCache: entry.promptCache as never } : {}),
        ...(entry.samplingParams ? { samplingParams: entry.samplingParams as never } : {}),
        baseUrl: entryUrl,
        apiKey: entryApiKey,
      } as ModelWithFallback;
      if (entry.fallback?.trim()) {
        pendingFallbacks.push([id, entry.fallback.trim()]);
      }
    }
  }
  return pendingFallbacks;
}

/**
 * Build the active model registry purely from declarative `pi-agent`-style `models.json`
 * (`options.config`, `options.modelsFile`, `env.MAY_MODELS_FILE`, `options.sharedRoot/models.json`,
 * or `./shared/models.json` when no explicit source option is given).
 * Host code intentionally hardcodes zero model IDs.
 */
export function createModelRegistry(
  env: NodeJS.ProcessEnv = process.env,
  options?: CreateModelRegistryOptions,
): ModelRegistry {
  const registry: ModelRegistry = {};
  let parsed: ModelsJsonConfig | undefined = options?.config;
  let sourceLabel = "inline models config";

  if (!parsed) {
    const explicitPath =
      options?.modelsFile?.trim() ||
      env.MAY_MODELS_FILE?.trim() ||
      (options?.sharedRoot ? join(options.sharedRoot, "models.json") : undefined);
    const modelsFilePath =
      explicitPath ??
      (!options ? resolve(process.cwd(), "shared", "models.json") : undefined);

    if (modelsFilePath && existsSync(modelsFilePath)) {
      parsed = JSON.parse(readFileSync(modelsFilePath, "utf8")) as ModelsJsonConfig;
      sourceLabel = modelsFilePath;
    } else if (modelsFilePath) {
      // Compatibility path for active or worker-pinned pre-v7 releases created before models.json snapshot capture.
      const releaseManifestPath = resolve(dirname(modelsFilePath), "..", "release.json");
      if (existsSync(releaseManifestPath)) {
        try {
          const manifest = JSON.parse(readFileSync(releaseManifestPath, "utf8")) as {
            id?: unknown;
            sourceCommit?: unknown;
          };
          if (typeof manifest.id === "string" && !manifest.id.endsWith("-definitions-v7")) {
            if (
              options?.projectRoot &&
              typeof manifest.sourceCommit === "string" &&
              /^[0-9a-f]{40}$/.test(manifest.sourceCommit)
            ) {
              try {
                const committed = execFileSync(
                  "git",
                  ["-C", options.projectRoot, "show", `${manifest.sourceCommit}:shared/models.json`],
                  { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
                );
                parsed = JSON.parse(committed) as ModelsJsonConfig;
                sourceLabel = `${manifest.sourceCommit}:shared/models.json`;
              } catch {
                // Commit predates shared/models.json; use complete pre-v7 compatibility catalog below.
              }
            }
            if (!parsed) {
              parsed = legacyPreV7Models as unknown as ModelsJsonConfig;
              sourceLabel = "legacy-pre-v7-models.json";
            }
          }
        } catch {
          // Malformed release metadata yields empty registry.
        }
      }
    }
  }

  if (!parsed) return registry;

  const fallbacks = applyModelsJsonConfig(registry, parsed, env);
  for (const [modelId, fallbackId] of fallbacks) {
    const target = registry[fallbackId];
    if (!target) {
      throw new Error(`Model '${modelId}' in ${sourceLabel} references unknown fallback '${fallbackId}'`);
    }
    registry[modelId]!.fallbackModel = target;
  }
  return registry;
}
