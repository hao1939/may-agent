import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import type { ModelWithApiKey } from "../lib/manager-utils.js";

// Endpoint routes retained from Pi 0.87.1 after their upstream catalog removal.
// A catalog refresh must not silently change the model served by these IDs.
export const LEGACY_ENDPOINT_MODELS = {
  "gpt-5.4": {
    id: "gpt-5.4",
    name: "GPT-5.4",
    api: "openai-responses",
    provider: "github-copilot",
    reasoning: true,
    input: ["text", "image"],
    cost: {
      input: 2.5,
      output: 15,
      cacheRead: 0.25,
      cacheWrite: 0,
      tiers: [
        {
          inputTokensAbove: 272000,
          input: 5,
          output: 22.5,
          cacheRead: 0.5,
          cacheWrite: 0,
        },
      ],
    },
    maxTokens: 128000,
    headers: {
      "User-Agent": "GitHubCopilotChat/0.35.0",
      "Editor-Version": "vscode/1.107.0",
      "Editor-Plugin-Version": "copilot-chat/0.35.0",
      "Copilot-Integration-Id": "vscode-chat",
    },
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: null,
    },
    compat: {
      supportsOpenAIGrammarTools: true,
      supportsMidConvoSystemMessages: true,
      supportsAdditionalTools: true,
      supportsStrictMode: true,
    },
    inputLimits: {
      images: {
        resize: {
          maxWidth: 2000,
          maxHeight: 2000,
          maxBytes: 4718592,
          jpegQuality: 80,
        },
      },
    },
    baseUrl: "http://localhost:4000",
  },
  "gpt-5.5": {
    id: "gpt-5.5",
    name: "GPT-5.5",
    api: "openai-responses",
    provider: "github-copilot",
    reasoning: true,
    input: ["text", "image"],
    cost: {
      input: 5,
      output: 30,
      cacheRead: 0.5,
      cacheWrite: 0,
      tiers: [
        {
          inputTokensAbove: 272000,
          input: 10,
          output: 45,
          cacheRead: 1,
          cacheWrite: 0,
        },
      ],
    },
    maxTokens: 128000,
    headers: {
      "User-Agent": "GitHubCopilotChat/0.35.0",
      "Editor-Version": "vscode/1.107.0",
      "Editor-Plugin-Version": "copilot-chat/0.35.0",
      "Copilot-Integration-Id": "vscode-chat",
    },
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: null,
    },
    compat: {
      supportsOpenAIGrammarTools: true,
      supportsMidConvoSystemMessages: true,
      supportsAdditionalTools: true,
      supportsStrictMode: true,
    },
    inputLimits: {
      images: {
        resize: {
          maxWidth: 2000,
          maxHeight: 2000,
          maxBytes: 4718592,
          jpegQuality: 80,
        },
      },
    },
    baseUrl: "http://localhost:4000",
  },
  "claude-opus-4.7": {
    id: "claude-opus-4.7",
    name: "Claude Opus 4.7",
    api: "anthropic-messages",
    provider: "github-copilot",
    reasoning: true,
    input: ["text", "image"],
    cost: {
      input: 5,
      output: 25,
      cacheRead: 0.5,
      cacheWrite: 6.25,
    },
    maxTokens: 32000,
    headers: {
      "User-Agent": "GitHubCopilotChat/0.35.0",
      "Editor-Version": "vscode/1.107.0",
      "Editor-Plugin-Version": "copilot-chat/0.35.0",
      "Copilot-Integration-Id": "vscode-chat",
    },
    thinkingLevelMap: {
      xhigh: "xhigh",
      max: "max",
      minimal: "low",
    },
    compat: {
      forceAdaptiveThinking: true,
      supportsTemperature: false,
    },
    inputLimits: {
      images: {
        resize: {
          maxWidth: 2000,
          maxHeight: 2000,
          maxBytes: 4718592,
          jpegQuality: 80,
        },
      },
    },
    baseUrl: "http://localhost:4000",
  },
} satisfies Record<string, Omit<Model<Api>, "contextWindow">>;

// Operational context caps for May's configured endpoint. Existing routes use
// verified limits; the GPT-6 trial starts with a conservative 400k cap, not a
// claim that its endpoint's full context window has been tested. Keep caps
// explicit so catalog changes cannot silently delay compaction.
const ENDPOINT_CONTEXT_WINDOWS = {
  "gpt-6-astra": 400_000,
  "gemini-4-argon": 200_000,
  "gemini-4-carbon": 200_000,
  "gemini-4-hydrogen": 200_000,
  "gemini-4-neon": 200_000,
  "gpt-6.1-sol": 400_000,
  "gpt-6.1-terra": 400_000,
  "gpt-6.2-sol": 400_000,
  "claude-opus-4-6": 72_000,
  "gpt-5.4": 400_000,
  "gpt-5.5": 400_000,
  "gpt-5.6-sol": 400_000,
  "deepseek-v4-flash": 128_000,
  "claude-opus-4.7": 200_000,
  "claude-opus-5": 200_000,
  "gemini-3.1-pro-preview": 200_000,
} as const;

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
  models?: ModelJsonEntry[];
};

/** Pi-style declarative models.json schema (`providers.<id>.models[]`). */
export type ModelsJsonConfig = {
  providers: Record<string, ProviderJsonEntry>;
};

export type CreateModelRegistryOptions = {
  /** Explicit path to a pi-style models.json file. */
  modelsFile?: string;
  /** Shared definition root containing optional `models.json`. */
  sharedRoot?: string;
};

function resolveProviderEndpoint(
  providerId: string,
  provider: ProviderJsonEntry,
  env: NodeJS.ProcessEnv,
  defaultBaseUrl: string,
  defaultApiKey: string,
): { baseUrl: string; apiKey: string } | null {
  const resolveToken = (raw: string | undefined, fallback: string): { value: string; fromCustomEnv?: string; missingCustomEnv?: string } => {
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
  const resolvedKey = resolveToken(provider.apiKey, defaultApiKey);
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
  defaultHeaders: Record<string, string>,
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
    const providerHeaders = provider.headers ?? (providerId === "github-copilot" ? defaultHeaders : undefined);

    for (const entry of provider.models ?? []) {
      const id = entry?.id?.trim();
      if (!id) throw new Error(`Provider '${providerId}' in models.json contains a model without a non-empty 'id'`);
      const existing = registry[id];
      const api = (entry.api ?? existing?.api ?? providerApi) as Api;
      const cost =
        entry.cost !== undefined
          ? entry.cost === null
            ? { input: Number.NaN, output: Number.NaN, cacheRead: Number.NaN, cacheWrite: Number.NaN }
            : entry.cost
          : (existing?.cost ?? { input: Number.NaN, output: Number.NaN, cacheRead: Number.NaN, cacheWrite: Number.NaN });
      const mergedCompat = {
        ...(existing?.compat as Record<string, unknown> | undefined),
        ...provider.compat,
        ...entry.compat,
      };
      registry[id] = {
        ...(existing ?? {}),
        id,
        name: entry.name ?? existing?.name ?? id,
        api,
        provider: providerId as Model<Api>["provider"],
        reasoning: entry.reasoning ?? existing?.reasoning ?? true,
        input: entry.input ?? (existing?.input as Array<"text" | "image"> | undefined) ?? ["text", "image"],
        contextWindow: entry.contextWindow ?? existing?.contextWindow ?? 200_000,
        maxTokens: entry.maxTokens ?? existing?.maxTokens ?? 65_536,
        cost,
        ...(providerHeaders || entry.headers
          ? { headers: { ...(providerHeaders ?? {}), ...(entry.headers ?? {}) } }
          : {}),
        ...(Object.keys(mergedCompat).length > 0 ? { compat: mergedCompat as Model<Api>["compat"] } : {}),
        ...(entry.thinkingLevelMap ? { thinkingLevelMap: entry.thinkingLevelMap as never } : {}),
        ...(entry.inputLimits ? { inputLimits: entry.inputLimits as never } : {}),
        ...(entry.samplingParams ? { samplingParams: entry.samplingParams as never } : {}),
        baseUrl: entry.baseUrl ? resolveProviderEndpoint(providerId, { baseUrl: entry.baseUrl }, env, defaultBaseUrl, defaultApiKey)?.baseUrl ?? endpoint.baseUrl : endpoint.baseUrl,
        apiKey: endpoint.apiKey,
      } as ModelWithFallback;
      if (entry.fallback?.trim()) {
        pendingFallbacks.push([id, entry.fallback.trim()]);
      }
    }
  }
  return pendingFallbacks;
}

export function createModelRegistry(
  env: NodeJS.ProcessEnv = process.env,
  options?: CreateModelRegistryOptions,
): ModelRegistry {
  const baseUrl = env.MODEL_BASE_URL || "http://localhost:4000";
  const apiKey = env.MODEL_API_KEY || "not-needed";
  const deepseekBaseUrl = env.DEEPSEEK_BASE_URL?.trim();
  const deepseekApiKey = env.DEEPSEEK_API_KEY?.trim();
  if (Boolean(deepseekBaseUrl) !== Boolean(deepseekApiKey)) {
    throw new Error("DeepSeek model configuration requires both DEEPSEEK_BASE_URL and DEEPSEEK_API_KEY");
  }
  const claudeOpus5: ModelWithApiKey = {
    ...getBuiltinModel("anthropic", "claude-opus-4-6"),
    id: "claude-opus-5",
    name: "Claude Opus 5",
    contextWindow: ENDPOINT_CONTEXT_WINDOWS["claude-opus-5"],
    baseUrl,
    apiKey,
  };

  const gemini4Base = getBuiltinModel("github-copilot", "gemini-4-argon");
  const gemini4Route = (
    id: "gemini-4-argon" | "gemini-4-carbon" | "gemini-4-hydrogen" | "gemini-4-neon",
    name: string,
    fallbackModel?: ModelWithApiKey,
  ): ModelWithFallback => ({
    ...gemini4Base,
    id,
    name,
    // This gateway serves Gemini 4 tool calls through Responses, not the
    // catalog's Chat Completions protocol, and advertises a 200k input cap.
    api: "openai-responses",
    contextWindow: ENDPOINT_CONTEXT_WINDOWS[id],
    baseUrl,
    apiKey,
    ...(fallbackModel ? { fallbackModel } : {}),
  });

  const registry: ModelRegistry = {
    "gpt-6-astra": {
      ...getBuiltinModel("github-copilot", "gpt-6-astra"),
      contextWindow: ENDPOINT_CONTEXT_WINDOWS["gpt-6-astra"],
      baseUrl,
      apiKey,
    },
    "gemini-4-argon": gemini4Route("gemini-4-argon", "Gemini 4 Argon"),
    "gemini-4-carbon": gemini4Route("gemini-4-carbon", "Gemini 4 Carbon", claudeOpus5),
    "gemini-4-hydrogen": gemini4Route("gemini-4-hydrogen", "Gemini 4 Hydrogen"),
    "gemini-4-neon": gemini4Route("gemini-4-neon", "Gemini 4 Neon", claudeOpus5),
    "gpt-6.1-sol": {
      ...getBuiltinModel("github-copilot", "gpt-6.1-sol"),
      contextWindow: ENDPOINT_CONTEXT_WINDOWS["gpt-6.1-sol"],
      baseUrl,
      apiKey,
      fallbackModel: claudeOpus5,
    },
    "gpt-6.1-terra": {
      ...getBuiltinModel("github-copilot", "gpt-6.1-terra"),
      contextWindow: ENDPOINT_CONTEXT_WINDOWS["gpt-6.1-terra"],
      baseUrl,
      apiKey,
      fallbackModel: claudeOpus5,
    },
    "gpt-6.2-sol": {
      // Explicit gateway route pending upstream catalog support. Keep the
      // requested identity intact; 400k is an operational cap, not full-window proof.
      id: "gpt-6.2-sol",
      name: "GPT-6.2 Sol",
      api: "openai-responses",
      provider: "github-copilot",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: ENDPOINT_CONTEXT_WINDOWS["gpt-6.2-sol"],
      maxTokens: 128_000,
      cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
      headers: getBuiltinModel("github-copilot", "gpt-6.1-sol").headers,
      baseUrl,
      apiKey,
    },
    "claude-opus-4-6": {
      ...getBuiltinModel("anthropic", "claude-opus-4-6"),
      contextWindow: ENDPOINT_CONTEXT_WINDOWS["claude-opus-4-6"],
      baseUrl,
      apiKey,
    },
    "gpt-5.4": {
      ...LEGACY_ENDPOINT_MODELS["gpt-5.4"],
      contextWindow: ENDPOINT_CONTEXT_WINDOWS["gpt-5.4"],
      baseUrl,
      apiKey,
    },
    "gpt-5.5": {
      ...LEGACY_ENDPOINT_MODELS["gpt-5.5"],
      contextWindow: ENDPOINT_CONTEXT_WINDOWS["gpt-5.5"],
      baseUrl,
      apiKey,
    },
    "gpt-5.6-sol": {
      ...getBuiltinModel("github-copilot", "gpt-5.6-sol"),
      contextWindow: ENDPOINT_CONTEXT_WINDOWS["gpt-5.6-sol"],
      baseUrl,
      apiKey,
      fallbackModel: claudeOpus5,
    },
    ...(deepseekBaseUrl && deepseekApiKey
      ? {
          "deepseek-v4-flash": {
            id: "deepseek-v4-flash",
            name: "DeepSeek V4 Flash",
            api: "openai-responses" as const,
            provider: "deepseek",
            reasoning: true,
            input: ["text" as const],
            contextWindow: ENDPOINT_CONTEXT_WINDOWS["deepseek-v4-flash"],
            maxTokens: 65_536,
            // The configured gateway has no verified tariff. NaN keeps Pi's
            // required rate shape without recording a false zero-cost estimate.
            cost: {
              input: Number.NaN,
              output: Number.NaN,
              cacheRead: Number.NaN,
              cacheWrite: Number.NaN,
            },
            compat: { supportsStrictMode: true },
            // Match the configured harness's high-effort Responses request.
            // Trial evidence does not establish reliable evaluator completion.
            samplingParams: {
              reasoning: { effort: "high", summary: "auto" },
              include: ["reasoning.encrypted_content"],
            },
            baseUrl: deepseekBaseUrl,
            apiKey: deepseekApiKey,
          },
        }
      : {}),
    "claude-opus-4.7": {
      ...LEGACY_ENDPOINT_MODELS["claude-opus-4.7"],
      contextWindow: ENDPOINT_CONTEXT_WINDOWS["claude-opus-4.7"],
      baseUrl,
      apiKey,
    },
    "claude-opus-5": claudeOpus5,
    "gemini-3.1-pro-preview": {
      // This endpoint route is independent of Pi's current public catalog.
      // Preserve its 0.81.1 metadata; do not silently select a different model
      // when an upstream catalog entry is retired.
      id: "gemini-3.1-pro-preview",
      name: "Gemini 3.1 Pro Preview",
      api: "openai-completions",
      provider: "github-copilot",
      reasoning: true,
      input: ["text", "image"],
      maxTokens: 64_000,
      cost: {
        input: 2,
        output: 12,
        cacheRead: 0.2,
        cacheWrite: 0,
        tiers: [{ inputTokensAbove: 200_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 0 }],
      },
      headers: {
        "User-Agent": "GitHubCopilotChat/0.35.0",
        "Editor-Version": "vscode/1.107.0",
        "Editor-Plugin-Version": "copilot-chat/0.35.0",
        "Copilot-Integration-Id": "vscode-chat",
      },
      compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false },
      contextWindow: ENDPOINT_CONTEXT_WINDOWS["gemini-3.1-pro-preview"],
      baseUrl,
      apiKey,
    },
  };
  // Overlay declarative pi-style models.json when present in shared/ or MAY_MODELS_FILE
  // so operators and Apps can add or tune models via JSON + /reload without rebuilding Host.
  const modelsFilePath =
    options?.modelsFile?.trim() ||
    env.MAY_MODELS_FILE?.trim() ||
    (options?.sharedRoot ? join(options.sharedRoot, "models.json") : undefined);
  if (modelsFilePath && existsSync(modelsFilePath)) {
    const parsed = JSON.parse(readFileSync(modelsFilePath, "utf8")) as ModelsJsonConfig;
    const defaultCopilotHeaders = getBuiltinModel("github-copilot", "gpt-6.1-sol").headers ?? {};
    const fallbacks = applyModelsJsonConfig(registry, parsed, env, defaultCopilotHeaders);
    for (const [modelId, fallbackId] of fallbacks) {
      const target = registry[fallbackId];
      if (!target) {
        throw new Error(`Model '${modelId}' in ${modelsFilePath} references unknown fallback '${fallbackId}'`);
      }
      registry[modelId]!.fallbackModel = target;
    }
  }

  // This configured endpoint supports the Responses strict field. Pi otherwise
  // omits it for Copilot catalog entries; omission can make optional tool fields
  // required upstream. Support lets Pi send its default strict:false without
  // rewriting schemas or changing model/tool validation.
  for (const model of Object.values(registry)) {
    if (model.api === "openai-responses") {
      model.compat = { supportsStrictMode: true, ...model.compat };
    }
  }
  return registry;
}
