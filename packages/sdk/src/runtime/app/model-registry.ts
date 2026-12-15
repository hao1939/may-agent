import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelWithApiKey } from "../lib/manager-utils.js";
import defaultModels from "./default-models.json" with { type: "json" };

export type ModelWithFallback = ModelWithApiKey & {
  /** Same-endpoint, same-credential fallback route used when the primary Copilot IDE token expires. */
  fallbackModel?: ModelWithApiKey;
  thinkingLevelMap?: Record<string, string | null | undefined>;
  inputLimits?: Record<string, unknown>;
  promptCache?: Record<string, unknown>;
  samplingParams?: Record<string, unknown>;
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
  /** Set `false` in an installation `shared/models.json` overlay to remove a built-in default route. */
  enabled?: boolean;
  name?: string;
  api?: Api;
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
  /** Optional fallback model ID sharing the same baseUrl and apiKey. */
  fallback?: string | null;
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

/** Pi-style declarative models.json schema (`providers.<id>.models[]`, direct `defaultModel`/`agents` bindings, and optional legacy `roles`). */
export type ModelsJsonConfig = {
  providers?: Record<string, ProviderJsonEntry>;
  /** Deployment-wide default model ID used for any agent without a more specific binding. */
  defaultModel?: string;
  /** Direct runtime agent-to-model bindings (`"<agent>"` or `"<appId>/<agent>"` -> concrete model ID). */
  agents?: Record<string, string>;
  /** Legacy logical role aliases (e.g. `strong`, `coding`, `fast`) mapped to concrete model IDs in the registry. */
  roles?: Record<string, string>;
};

export type AgentModelBindings = {
  defaultModel?: string;
  agents: Record<string, string>;
};

const AGENT_MODEL_BINDINGS_SYMBOL = Symbol.for("may-agent.modelRegistry.bindings");
const FORBIDDEN_BINDING_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export function getModelRegistryBindings(
  models: Record<string, ModelWithApiKey>,
): AgentModelBindings | undefined {
  return (models as Record<symbol, AgentModelBindings | undefined>)[AGENT_MODEL_BINDINGS_SYMBOL];
}

export function copyModelRegistryBindings(
  target: Record<string, ModelWithApiKey>,
  source: Record<string, ModelWithApiKey>,
): void {
  const bindings = getModelRegistryBindings(source);
  if (bindings) {
    Object.defineProperty(target, AGENT_MODEL_BINDINGS_SYMBOL, {
      value: { defaultModel: bindings.defaultModel, agents: { ...bindings.agents } } satisfies AgentModelBindings,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  } else {
    delete (target as Record<symbol, unknown>)[AGENT_MODEL_BINDINGS_SYMBOL];
  }
}

/**
 * Resolve the concrete model for an agent using runtime bindings first:
 *   1. `models.json` `agents["<appId>/<name>"]` (App-scoped binding)
 *   2. `models.json` `agents["<name>"]` (agent-name binding)
 *   3. `agent.json` `model` (optional explicit declaration / legacy role)
 *   4. `models.json` `defaultModel` (deployment fallback)
 */
export function resolveAgentModel(
  models: Record<string, ModelWithApiKey>,
  target: { name: string; appId?: string; configModel?: string },
): { modelId: string; model: ModelWithFallback } | null {
  const bindings = getModelRegistryBindings(models);
  const candidates: string[] = [];
  if (bindings) {
    if (target.appId) {
      const scoped = bindings.agents[`${target.appId}/${target.name}`];
      if (scoped) candidates.push(scoped);
    }
    const named = bindings.agents[target.name];
    if (named) candidates.push(named);
  }
  if (target.configModel?.trim()) {
    candidates.push(target.configModel.trim());
  }
  if (bindings?.defaultModel) {
    candidates.push(bindings.defaultModel);
  }
  for (const key of candidates) {
    if (Object.prototype.hasOwnProperty.call(models, key) && models[key]) {
      return { modelId: key, model: models[key] as ModelWithFallback };
    }
  }
  return null;
}

export type CreateModelRegistryOptions = {
  /** Explicit path to a single deployment-local models.json file (loaded standalone, no overlay). */
  modelsFile?: string;
  /** Legacy shared definition root containing optional `models.json` (used only when no deployment-local models.json is configured). */
  sharedRoot?: string;
  /** Inline pi-style config (useful for isolated tests without temporary files). */
  config?: ModelsJsonConfig;
  /** Initial caller-supplied models merged before legacy/inline overlays so `enabled: false` removes matching entries. */
  baseModels?: Record<string, ModelWithApiKey>;
  /** Caller-supplied model overrides applied after file loading and before fallback linking and role resolution. */
  overrideModels?: Record<string, ModelWithApiKey>;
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
  pendingFallbacks: Map<string, string>,
  pendingRoles?: Map<string, string>,
  pendingBindings?: { defaultModel?: string; agents: Map<string, string> },
): void {
  const defaultBaseUrl = env.MODEL_BASE_URL || "http://localhost:4000";
  const defaultApiKey = env.MODEL_API_KEY || "not-needed";

  const hasProviders = Boolean(config && typeof config === "object" && config.providers && typeof config.providers === "object");
  const hasRoles = Boolean(config && typeof config === "object" && config.roles && typeof config.roles === "object");
  const hasBindings = Boolean(
    config && typeof config === "object" && (config.defaultModel !== undefined || (config.agents && typeof config.agents === "object")),
  );
  if (!hasProviders && !hasRoles && !hasBindings) {
    throw new Error("models.json requires a top-level 'providers', 'defaultModel', 'agents', or 'roles' entry");
  }

  for (const [providerId, provider] of Object.entries(config.providers ?? {})) {
    if (!provider || typeof provider !== "object") continue;
    const endpoint = resolveProviderEndpoint(providerId, provider, env, defaultBaseUrl, defaultApiKey);
    if (!endpoint) continue;

    for (const entry of provider.models ?? []) {
      const id = entry?.id?.trim();
      if (!id) throw new Error(`Provider '${providerId}' in models.json contains a model without a non-empty 'id'`);
      if ("baseUrl" in (entry as Record<string, unknown>) && (entry as Record<string, unknown>).baseUrl !== undefined) {
        throw new Error(
          `Model '${providerId}/${id}' in models.json cannot override baseUrl; configure baseUrl on provider '${providerId}'`,
        );
      }
      if (entry.enabled === false) {
        delete registry[id];
        pendingFallbacks.delete(id);
        continue;
      }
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

      const prior = registry[id];
      const api = (entry.api ?? provider.api ?? prior?.api ?? "openai-responses") as Api;
      const cost =
        entry.cost !== undefined
          ? entry.cost === null
            ? { ...UNPRICED_COST }
            : entry.cost
          : (prior?.cost ?? { ...UNPRICED_COST });
      const mergedCompat = {
        ...(api === "openai-responses" ? { supportsStrictMode: true } : {}),
        ...(prior?.compat as Record<string, unknown> | undefined),
        ...provider.compat,
        ...entry.compat,
      };
      const mergedHeaders =
        prior?.headers || provider.headers || entry.headers
          ? { ...(prior?.headers ?? {}), ...(provider.headers ?? {}), ...(entry.headers ?? {}) }
          : undefined;
      const mergedLimits = entry.inputLimits ?? provider.inputLimits ?? prior?.inputLimits;
      const mergedThinkingMap = entry.thinkingLevelMap ?? prior?.thinkingLevelMap;
      const mergedPromptCache = entry.promptCache ?? prior?.promptCache;
      const mergedSampling = entry.samplingParams ?? prior?.samplingParams;

      registry[id] = {
        id,
        name: entry.name ?? prior?.name ?? id,
        api,
        provider: providerId as Model<Api>["provider"],
        reasoning: entry.reasoning ?? prior?.reasoning ?? true,
        input: entry.input ?? (prior?.input as Array<"text" | "image"> | undefined) ?? ["text", "image"],
        contextWindow: entry.contextWindow ?? prior?.contextWindow ?? 200_000,
        maxTokens: entry.maxTokens ?? prior?.maxTokens ?? 65_536,
        cost,
        ...(mergedHeaders ? { headers: mergedHeaders } : {}),
        ...(Object.keys(mergedCompat).length > 0 ? { compat: mergedCompat as Model<Api>["compat"] } : {}),
        ...(mergedThinkingMap ? { thinkingLevelMap: mergedThinkingMap } : {}),
        ...(mergedLimits ? { inputLimits: mergedLimits } : {}),
        ...(mergedPromptCache ? { promptCache: mergedPromptCache } : {}),
        ...(mergedSampling ? { samplingParams: mergedSampling } : {}),
        baseUrl: endpoint.baseUrl,
        apiKey: endpoint.apiKey,
      } as ModelWithFallback;

      if (entry.fallback === null) {
        pendingFallbacks.delete(id);
      } else if (entry.fallback?.trim()) {
        pendingFallbacks.set(id, entry.fallback.trim());
      } else if (prior && (prior.baseUrl !== endpoint.baseUrl || prior.apiKey !== endpoint.apiKey)) {
        pendingFallbacks.delete(id);
      }
    }
  }

  if (pendingRoles && config.roles) {
    for (const [rawRole, rawTarget] of Object.entries(config.roles)) {
      const role = rawRole.trim();
      const target = typeof rawTarget === "string" ? rawTarget.trim() : "";
      if (!role || !target) {
        throw new Error(`Role '${rawRole}' in models.json requires a non-empty target model ID`);
      }
      pendingRoles.set(role, target);
    }
  }

  if (pendingBindings) {
    if (config.defaultModel !== undefined) {
      const target = typeof config.defaultModel === "string" ? config.defaultModel.trim() : "";
      if (!target) {
        throw new Error("defaultModel in models.json must be a non-empty model ID");
      }
      pendingBindings.defaultModel = target;
    }
    if (config.agents) {
      for (const [rawAgent, rawTarget] of Object.entries(config.agents)) {
        const agentKey = rawAgent.trim();
        const target = typeof rawTarget === "string" ? rawTarget.trim() : "";
        if (!agentKey || FORBIDDEN_BINDING_KEYS.has(agentKey) || !target) {
          throw new Error(`Agent binding '${rawAgent}' in models.json requires a valid agent name and non-empty model ID`);
        }
        pendingBindings.agents.set(agentKey, target);
      }
    }
  }
}

/**
 * Build the active model registry from a single deployment-local `models.json` file
 * (`options.modelsFile` or `env.MAY_MODELS_FILE`) with zero multi-file overlaying.
 * Falls back to the SDK's `default-models.json` (optionally with legacy
 * `options.sharedRoot/models.json` or inline `options.config`) only when no
 * deployment-local `models.json` is configured.
 */
export function createModelRegistry(
  env: NodeJS.ProcessEnv = process.env,
  options?: CreateModelRegistryOptions,
): ModelRegistry {
  const registry: ModelRegistry = {};
  const pendingFallbacks = new Map<string, string>();
  const pendingRoles = new Map<string, string>();
  const pendingBindings: { defaultModel?: string; agents: Map<string, string> } = { agents: new Map() };

  const explicitFile = options?.modelsFile?.trim();
  const envFile = env.MAY_MODELS_FILE?.trim();
  const localFile = options?.config ? undefined : (explicitFile || envFile);

  let sourceLabel = "default-models.json";
  if (localFile) {
    // Single deployment-local models.json: load standalone with zero cloud-default leakage or overlaying.
    const parsed = JSON.parse(readFileSync(localFile, "utf8")) as ModelsJsonConfig;
    sourceLabel = localFile;
    applyModelsJsonConfig(registry, parsed, env, pendingFallbacks, pendingRoles, pendingBindings);
  } else {
    applyModelsJsonConfig(registry, defaultModels as unknown as ModelsJsonConfig, env, pendingFallbacks, pendingRoles, pendingBindings);

    if (options?.baseModels) {
      const inherited = getModelRegistryBindings(options.baseModels);
      if (inherited?.defaultModel) pendingBindings.defaultModel = inherited.defaultModel;
      if (inherited?.agents) {
        for (const [k, v] of Object.entries(inherited.agents)) pendingBindings.agents.set(k, v);
      }
      for (const [key, model] of Object.entries(options.baseModels)) {
        // Ignore previously resolved role aliases when a registry is round-tripped.
        if (model.id !== key && options.baseModels[model.id] === model) continue;
        pendingFallbacks.delete(key);
        const copy = { ...model } as ModelWithFallback;
        if (copy.fallbackModel?.id) {
          pendingFallbacks.set(key, copy.fallbackModel.id);
          delete copy.fallbackModel;
        }
        registry[key] = copy;
      }
    }

    if (options?.config) {
      sourceLabel = "inline models config";
      applyModelsJsonConfig(registry, options.config, env, pendingFallbacks, pendingRoles, pendingBindings);
    } else if (options?.sharedRoot !== undefined) {
      const sharedModelsFile = join(options.sharedRoot, "models.json");
      if (existsSync(sharedModelsFile)) {
        const parsed = JSON.parse(readFileSync(sharedModelsFile, "utf8")) as ModelsJsonConfig;
        sourceLabel = sharedModelsFile;
        applyModelsJsonConfig(registry, parsed, env, pendingFallbacks, pendingRoles, pendingBindings);
      }
    }
  }

  // Apply caller overrides before fallback linking and role/binding resolution so both
  // fallbacks and bindings see caller-only models and overridden concrete endpoints.
  if (options?.overrideModels) {
    const overrideBindings = getModelRegistryBindings(options.overrideModels);
    if (overrideBindings?.defaultModel) pendingBindings.defaultModel = overrideBindings.defaultModel;
    if (overrideBindings?.agents) {
      for (const [k, v] of Object.entries(overrideBindings.agents)) pendingBindings.agents.set(k, v);
    }
    for (const [key, model] of Object.entries(options.overrideModels)) {
      if (model.id !== key && options.overrideModels[model.id] === model) continue;
      pendingFallbacks.delete(key);
      registry[key] = model as ModelWithFallback;
    }
  }

  const concreteIds = new Set(Object.keys(registry));

  for (const [modelId, fallbackId] of pendingFallbacks.entries()) {
    if (!concreteIds.has(modelId)) continue;
    const source = registry[modelId]!;
    if (!concreteIds.has(fallbackId)) {
      throw new Error(`Model '${modelId}' in ${sourceLabel} references unknown fallback '${fallbackId}'`);
    }
    const target = registry[fallbackId]!;
    if (target.baseUrl !== source.baseUrl || target.apiKey !== source.apiKey) {
      throw new Error(
        `Model '${modelId}' in ${sourceLabel} cannot use fallback '${fallbackId}' across different baseUrl or apiKey credentials`,
      );
    }
    source.fallbackModel = target;
  }

  for (const [role, targetId] of pendingRoles.entries()) {
    if (concreteIds.has(role)) {
      throw new Error(`Role '${role}' in ${sourceLabel} conflicts with existing concrete model ID '${role}'`);
    }
    if (!concreteIds.has(targetId)) {
      throw new Error(`Role '${role}' in ${sourceLabel} references unknown target model '${targetId}'`);
    }
    // Map the logical role directly to the concrete ModelWithFallback so runtime
    // context, transcripts, and execution_usage always record the true provider/id.
    registry[role] = registry[targetId]!;
  }

  if (pendingBindings.defaultModel !== undefined && !concreteIds.has(pendingBindings.defaultModel)) {
    throw new Error(
      `defaultModel '${pendingBindings.defaultModel}' in ${sourceLabel} references unknown concrete model`,
    );
  }
  const validatedAgents: Record<string, string> = Object.create(null);
  for (const [agentKey, targetId] of pendingBindings.agents.entries()) {
    if (!concreteIds.has(targetId)) {
      throw new Error(
        `Agent binding '${agentKey}' in ${sourceLabel} references unknown concrete model '${targetId}'`,
      );
    }
    validatedAgents[agentKey] = targetId;
  }
  if (pendingBindings.defaultModel !== undefined || Object.keys(validatedAgents).length > 0) {
    Object.defineProperty(registry, AGENT_MODEL_BINDINGS_SYMBOL, {
      value: {
        ...(pendingBindings.defaultModel !== undefined ? { defaultModel: pendingBindings.defaultModel } : {}),
        agents: validatedAgents,
      } satisfies AgentModelBindings,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }

  return registry;
}
