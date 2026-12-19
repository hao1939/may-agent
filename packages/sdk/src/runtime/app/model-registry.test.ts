import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import {
  createModelRegistry,
  withGithubCopilotIdeTokenRecovery,
  type ModelsJsonConfig,
} from "@may-agent/sdk/runtime";

const fixtureConfig: ModelsJsonConfig = {
  providers: {
    anthropic: {
      baseUrl: "$MODEL_BASE_URL",
      apiKey: "$MODEL_API_KEY",
      api: "anthropic-messages",
      models: [
        {
          id: "claude-opus-5",
          name: "Claude Opus 5",
          contextWindow: 200_000,
          maxTokens: 128_000,
          cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
        },
      ],
    },
    "github-copilot": {
      baseUrl: "$MODEL_BASE_URL",
      apiKey: "$MODEL_API_KEY",
      api: "openai-responses",
      models: [
        {
          id: "gemini-4-neon",
          name: "Gemini 4 Neon",
          contextWindow: 200_000,
          maxTokens: 65_536,
          fallback: "claude-opus-5",
        },
        {
          id: "gemini-4-carbon",
          name: "Gemini 4 Carbon",
          contextWindow: 200_000,
          maxTokens: 65_536,
          fallback: "claude-opus-5",
        },
        {
          id: "gpt-6.1-sol",
          name: "GPT-6.1 Sol",
          contextWindow: 400_000,
          maxTokens: 128_000,
          fallback: "claude-opus-5",
          compat: {
            supportsStrictMode: true,
            supportsMidConvoSystemMessages: true,
            supportsAdditionalTools: true,
            supportsOpenAIGrammarTools: true,
          },
        },
        {
          id: "gpt-6.2-sol",
          name: "GPT-6.2 Sol",
          contextWindow: 400_000,
          maxTokens: 128_000,
          cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
        },
      ],
    },
    deepseek: {
      name: "DeepSeek",
      baseUrl: "$DEEPSEEK_BASE_URL",
      apiKey: "$DEEPSEEK_API_KEY",
      api: "openai-responses",
      models: [
        {
          id: "deepseek-v4-flash",
          name: "DeepSeek V4 Flash",
          input: ["text"],
          contextWindow: 128_000,
          maxTokens: 65_536,
          cost: null,
          samplingParams: {
            reasoning: { effort: "high", summary: "auto" },
            include: ["reasoning.encrypted_content"],
          },
        },
      ],
    },
  },
};

describe("model registry", () => {
  it("loads the declarative default-models.json baseline when shared/models.json is absent, and allows enabled:false removal", () => {
    const emptyShared = mkdtempSync(join(tmpdir(), "may-empty-models-"));
    try {
      const baseline = createModelRegistry({}, { sharedRoot: emptyShared });
      expect(baseline["gemini-4-neon"]?.id).toBe("gemini-4-neon");
      expect(baseline["gpt-6.1-sol"]?.id).toBe("gpt-6.1-sol");
      expect(baseline["claude-opus-5"]?.id).toBe("claude-opus-5");

      const disabled = createModelRegistry(
        {},
        {
          config: {
            providers: {
              "github-copilot": {
                models: [{ id: "gpt-5.4", enabled: false }],
              },
            },
          },
        },
      );
      expect(disabled["gpt-5.4"]).toBeUndefined();

      // Replacing a fallback-enabled baseline model via baseModels without a fallback clears the baseline fallback
      // (both across endpoints and on the same gateway).
      const baseSol = {
        ...baseline["gpt-6.1-sol"]!,
        baseUrl: "https://independent-sol.example.test/v1",
        apiKey: "sol-only-key",
        fallbackModel: undefined,
      };
      const replacedCrossEndpoint = createModelRegistry({}, { baseModels: { "gpt-6.1-sol": baseSol } });
      expect(replacedCrossEndpoint["gpt-6.1-sol"]?.baseUrl).toBe("https://independent-sol.example.test/v1");
      expect(replacedCrossEndpoint["gpt-6.1-sol"]?.fallbackModel).toBeUndefined();

      const sameGwNoFallback = { ...baseline["gpt-6.1-sol"]!, fallbackModel: undefined };
      const replacedSameGw = createModelRegistry({}, { baseModels: { "gpt-6.1-sol": sameGwNoFallback } });
      expect(replacedSameGw["gpt-6.1-sol"]?.fallbackModel).toBeUndefined();

      // Provider-level api in an overlay beats prior.api when entry.api is omitted, while omitting provider.api preserves prior.api.
      const rehomed = createModelRegistry(
        {},
        {
          config: {
            providers: {
              "responses-gateway": {
                api: "openai-responses",
                models: [{ id: "claude-opus-5" }],
              },
              anthropic: {
                models: [{ id: "claude-opus-4-6", maxTokens: 32_000 }],
              },
            },
          },
        },
      );
      expect(rehomed["claude-opus-5"]?.api).toBe("openai-responses");
      expect(rehomed["claude-opus-4-6"]?.api).toBe("anthropic-messages");
      expect(rehomed["claude-opus-4-6"]?.maxTokens).toBe(32_000);
    } finally {
      rmSync(emptyShared, { recursive: true, force: true });
    }
  });

  it("routes declarative models through the configured endpoint with fallbacks", () => {
    const registry = createModelRegistry(
      {
        MODEL_BASE_URL: "http://model-endpoint:4000",
        MODEL_API_KEY: "endpoint-key",
      },
      { config: fixtureConfig },
    );

    expect(registry["gemini-4-neon"]).toMatchObject({
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      api: "openai-responses",
      baseUrl: "http://model-endpoint:4000",
      apiKey: "endpoint-key",
      contextWindow: 200_000,
    });
    expect(registry["gemini-4-neon"]?.fallbackModel).toBe(registry["claude-opus-5"]);
    expect(registry["gemini-4-carbon"]?.fallbackModel).toBe(registry["claude-opus-5"]);
    expect(registry["gpt-6.1-sol"]?.fallbackModel).toBe(registry["claude-opus-5"]);
    expect(registry["gpt-6.2-sol"]).toMatchObject({
      id: "gpt-6.2-sol",
      name: "GPT-6.2 Sol",
      api: "openai-responses",
      provider: "github-copilot",
      baseUrl: "http://model-endpoint:4000",
      apiKey: "endpoint-key",
      contextWindow: 400_000,
      maxTokens: 128_000,
      cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    });
    expect(registry["gpt-6.2-sol"]?.fallbackModel).toBeUndefined();
    for (const [name, model] of Object.entries(registry)) expect(name).toBe(model.id);
  });

  it("uses local no-auth endpoint defaults without inventing an unconfigured custom provider route", () => {
    const registry = createModelRegistry({}, { config: fixtureConfig });

    expect(registry["gpt-6.1-sol"]?.baseUrl).toBe("http://localhost:4000");
    expect(registry["claude-opus-5"]?.apiKey).toBe("not-needed");
    expect(registry["deepseek-v4-flash"]).toBeUndefined();
  });

  it("registers DeepSeek only with its complete independent route", () => {
    const registry = createModelRegistry(
      {
        MODEL_BASE_URL: "http://shared-endpoint:4000",
        MODEL_API_KEY: "shared-key",
        DEEPSEEK_BASE_URL: "https://deepseek.example.test/v1",
        DEEPSEEK_API_KEY: "deepseek-key",
      },
      { config: fixtureConfig },
    );

    expect(registry["deepseek-v4-flash"]).toMatchObject({
      id: "deepseek-v4-flash",
      name: "DeepSeek V4 Flash",
      api: "openai-responses",
      provider: "deepseek",
      reasoning: true,
      input: ["text"],
      contextWindow: 128_000,
      maxTokens: 65_536,
      compat: { supportsStrictMode: true },
      samplingParams: {
        reasoning: { effort: "high", summary: "auto" },
        include: ["reasoning.encrypted_content"],
      },
      baseUrl: "https://deepseek.example.test/v1",
      apiKey: "deepseek-key",
    });
    expect(Number.isNaN(registry["deepseek-v4-flash"]?.cost.input)).toBe(true);
    expect(registry["gpt-6.1-sol"]?.baseUrl).toBe("http://shared-endpoint:4000");
  });

  it("rejects partial DeepSeek configuration without exposing its value", () => {
    expect(() =>
      createModelRegistry({ DEEPSEEK_BASE_URL: "https://deepseek.example.test/v1" }, { config: fixtureConfig }),
    ).toThrow("requires both DEEPSEEK_BASE_URL and DEEPSEEK_API_KEY");
    expect(() => createModelRegistry({ DEEPSEEK_API_KEY: "private-value" }, { config: fixtureConfig })).toThrow(
      "requires both DEEPSEEK_BASE_URL and DEEPSEEK_API_KEY",
    );
  });

  it("preserves optional tool fields in configured Responses requests", async () => {
    const registry = createModelRegistry(
      {
        MODEL_BASE_URL: "http://127.0.0.1:9",
        DEEPSEEK_BASE_URL: "http://127.0.0.1:10/v1",
        DEEPSEEK_API_KEY: "synthetic-unused",
      },
      { config: fixtureConfig },
    );
    const parameters = Type.Object({
      result: Type.Union([
        Type.Object({
          decision: Type.Literal("prepared"),
          spec: Type.String(),
          native: Type.Optional(Type.Literal(true)),
          retry: Type.Optional(Type.Object({ afterRunId: Type.Integer({ minimum: 1 }) })),
        }),
        Type.Object({ decision: Type.Literal("blocked"), reason: Type.String() }),
      ]),
    });
    for (const name of ["gpt-6.1-sol", "gpt-6.2-sol", "gemini-4-neon", "gemini-4-carbon", "deepseek-v4-flash"]) {
      let payload: unknown;
      const model = registry[name]!;
      const response = streamSimple(
        model,
        {
          messages: [{ role: "user", content: "Return one selection with no native route or retry.", timestamp: 0 }],
          tools: [{ name: "finish", description: "Return the step result.", parameters }],
        },
        {
          apiKey: "synthetic-unused",
          onPayload(value) {
            payload = value;
            throw new Error("payload-captured-no-network");
          },
        },
      );
      const result = await response.result();
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toContain("payload-captured-no-network");
      const request = payload as { tools?: unknown[]; input: Array<{ type?: string; tools?: unknown[] }> };
      const tools =
        model.compat?.supportsAdditionalTools && model.compat?.supportsMidConvoSystemMessages
          ? request.input.filter((item) => item.type === "additional_tools").flatMap((item) => item.tools ?? [])
          : request.tools;
      expect(tools).toMatchObject([{ type: "function", name: "finish", strict: false, parameters }]);
      if (name === "deepseek-v4-flash") {
        expect(payload).toMatchObject({
          reasoning: { effort: "high", summary: "auto" },
          include: ["reasoning.encrypted_content"],
        });
      }
    }
  });

  it("loads declarative pi-style shared/models.json from disk without Host code changes", () => {
    const sharedRoot = mkdtempSync(join(tmpdir(), "may-models-json-"));
    try {
      writeFileSync(
        join(sharedRoot, "models.json"),
        JSON.stringify({
          providers: {
            anthropic: {
              baseUrl: "$MODEL_BASE_URL",
              apiKey: "$MODEL_API_KEY",
              api: "anthropic-messages",
              models: [{ id: "claude-opus-5", contextWindow: 200_000 }],
            },
            "github-copilot": {
              baseUrl: "$MODEL_BASE_URL",
              apiKey: "$MODEL_API_KEY",
              api: "openai-responses",
              compat: { supportsStrictMode: true },
              models: [
                {
                  id: "gpt-6.3-future",
                  name: "GPT-6.3 Future",
                  contextWindow: 400_000,
                  maxTokens: 128_000,
                  cost: { input: 1.5, output: 8, cacheRead: 0.1, cacheWrite: 2 },
                  fallback: "claude-opus-5",
                },
                {
                  id: "unpriced-experimental",
                  contextWindow: 200_000,
                },
              ],
            },
          },
        }),
      );
      const registry = createModelRegistry(
        { MODEL_BASE_URL: "http://gateway:4000", MODEL_API_KEY: "gw-key" },
        { sharedRoot },
      );
      expect(registry["gpt-6.3-future"]).toMatchObject({
        id: "gpt-6.3-future",
        name: "GPT-6.3 Future",
        api: "openai-responses",
        baseUrl: "http://gateway:4000",
        apiKey: "gw-key",
        contextWindow: 400_000,
        maxTokens: 128_000,
        compat: { supportsStrictMode: true },
      });
      expect(registry["gpt-6.3-future"]?.fallbackModel).toBe(registry["claude-opus-5"]);
      expect(Number.isNaN(registry["unpriced-experimental"]?.cost.input)).toBe(true);
    } finally {
      rmSync(sharedRoot, { recursive: true, force: true });
    }
  });

  it("loads a single deployment-local models.json (MAY_MODELS_FILE) standalone with zero cloud-default leakage and resolves logical roles", () => {
    const dir = mkdtempSync(join(tmpdir(), "may-roles-"));
    try {
      const envFile = join(dir, "local-models.json");
      const localConfig = {
        providers: {
          "local-llama": {
            baseUrl: "http://127.0.0.1:8081/v1",
            api: "openai-completions",
            models: [
              { id: "qwen3-coder-30b", contextWindow: 65_536, maxTokens: 8_192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
              { id: "qwen3-8b", contextWindow: 32_768, maxTokens: 4_096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
            ],
          },
        },
        roles: {
          strong: "qwen3-coder-30b",
          coding: "qwen3-coder-30b",
          fast: "qwen3-8b",
        },
      };
      writeFileSync(envFile, JSON.stringify(localConfig));

      const sharedDir = mkdtempSync(join(tmpdir(), "may-shared-roles-"));
      try {
        writeFileSync(
          join(sharedDir, "models.json"),
          JSON.stringify({ roles: { strong: "gpt-6.2-sol" } }),
        );
        // MAY_MODELS_FILE loads standalone (no cloud defaults or sharedRoot models leak in).
        const envRegistry = createModelRegistry({ MAY_MODELS_FILE: envFile }, { sharedRoot: sharedDir });
        expect(envRegistry["strong"]).toBe(envRegistry["qwen3-coder-30b"]);
        expect(envRegistry["strong"]?.provider).toBe("local-llama");
        expect(envRegistry["strong"]?.id).toBe("qwen3-coder-30b");
        expect(envRegistry["fast"]?.id).toBe("qwen3-8b");
        expect(envRegistry["gpt-6.2-sol"]).toBeUndefined();
        expect(envRegistry["claude-opus-5"]).toBeUndefined();

        // Round-tripping the returned registry through overrideModels or baseModels ignores role aliases without collision.
        const roundTripOverride = createModelRegistry(
          { MAY_MODELS_FILE: envFile },
          { sharedRoot: sharedDir, overrideModels: envRegistry },
        );
        expect(roundTripOverride["strong"]?.id).toBe("qwen3-coder-30b");
        const roundTripBase = createModelRegistry(
          {},
          { baseModels: envRegistry, config: { roles: { strong: "qwen3-coder-30b" } } },
        );
        expect(roundTripBase["strong"]?.id).toBe("qwen3-coder-30b");
      } finally {
        rmSync(sharedDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves direct runtime defaultModel and agents bindings with app-scoped precedence and allows omitting agent.json model", async () => {
    const { resolveAgentModel } = await import("./model-registry.js");
    const { validateAgentConfig } = await import("./loader/agent-config.js");
    const registry = createModelRegistry(
      {},
      {
        config: {
          providers: {
            "local-llama": {
              baseUrl: "http://127.0.0.1:8081/v1",
              api: "openai-completions",
              models: [
                { id: "m-default", contextWindow: 65_536, maxTokens: 8_192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
                { id: "m-bob", contextWindow: 65_536, maxTokens: 8_192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
                { id: "m-eval", contextWindow: 65_536, maxTokens: 8_192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
              ],
            },
          },
          defaultModel: "m-default",
          agents: {
            bob: "m-bob",
            "alex/evaluator": "m-eval",
          },
        },
      },
    );

    // Precedence: app-scoped agents["alex/evaluator"] > agents["bob"] > configModel > defaultModel.
    expect(resolveAgentModel(registry, { name: "evaluator", appId: "alex" })?.model.id).toBe("m-eval");
    expect(resolveAgentModel(registry, { name: "evaluator", appId: "other" })?.model.id).toBe("m-default");
    expect(resolveAgentModel(registry, { name: "bob", appId: "alex", configModel: "m-default" })?.model.id).toBe("m-bob");
    expect(resolveAgentModel(registry, { name: "may" })?.model.id).toBe("m-default");

    // Agent config omitting `model` validates cleanly when defaultModel or agents binding exists.
    expect(
      validateAgentConfig(
        { name: "may", description: "deputy", domain: "ops", tools: ["finish"] },
        registry,
        "/tmp",
        "may",
      ),
    ).toEqual([]);

    // Round-tripping through overrideModels preserves defaultModel and agents bindings.
    const roundTripped = createModelRegistry({}, { overrideModels: registry });
    expect(resolveAgentModel(roundTripped, { name: "evaluator", appId: "alex" })?.model.id).toBe("m-eval");
    expect(resolveAgentModel(roundTripped, { name: "may" })?.model.id).toBe("m-default");

    // Rejects unknown defaultModel, unknown agent binding target, and prototype keys.
    expect(() => createModelRegistry({}, { config: { defaultModel: "missing-model" } })).toThrow(/defaultModel/);
    expect(() => createModelRegistry({}, { config: { agents: { bob: "missing-model" } } })).toThrow(/Agent binding 'bob'/);
    expect(() =>
      createModelRegistry({}, { config: { agents: JSON.parse('{"__proto__":"m-default"}') } }),
    ).toThrow(/Agent binding/);
  });

  it("rejects logical roles pointing to an unknown target, inherited prototype name, or another role", () => {
    for (const roles of [
      { strong: "does-not-exist" },
      { strong: "toString" },
      { strong: "constructor" },
      { first: "gpt-6.1-sol", second: "first" },
    ]) {
      expect(() => createModelRegistry({}, { config: { roles } })).toThrow("unknown target model");
    }
  });

  it("rejects logical roles that collide with an existing concrete model ID", () => {
    expect(() =>
      createModelRegistry(
        {},
        {
          config: {
            roles: {
              "gpt-6.2-sol": "claude-opus-5",
            },
          },
        },
      ),
    ).toThrow("conflicts with existing concrete model ID");
  });

  it("applies overrideModels before fallback linking and role resolution", () => {
    const customModel = {
      id: "caller-only-model",
      name: "Caller Only",
      api: "openai-completions" as const,
      provider: "custom-caller" as never,
      reasoning: false,
      input: ["text"] as Array<"text" | "image">,
      contextWindow: 32_768,
      maxTokens: 4_096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      baseUrl: "http://localhost:4000",
      apiKey: "not-needed",
    };
    const overriddenFallback = {
      ...customModel,
      id: "claude-opus-5",
      name: "Overridden Fallback",
    };
    const registry = createModelRegistry(
      {},
      {
        config: {
          providers: {
            "github-copilot": {
              models: [{ id: "gpt-6.1-sol", fallback: "claude-opus-5" }],
            },
          },
          roles: {
            custom: "caller-only-model",
            coding: "gpt-6.1-sol",
          },
        },
        overrideModels: {
          "caller-only-model": customModel,
          "claude-opus-5": overriddenFallback,
        },
      },
    );
    expect(registry["custom"]).toBe(customModel);
    expect(registry["coding"]?.fallbackModel).toBe(overriddenFallback);
  });

  it.each([
    [{ id: "bad-zero-win", contextWindow: 0 }, "gpt-provider/bad-zero-win"],
    [{ id: "bad-neg-win", contextWindow: -100 }, "gpt-provider/bad-neg-win"],
    [{ id: "bad-nan-win", contextWindow: Number.NaN }, "gpt-provider/bad-nan-win"],
    [{ id: "bad-str-win", contextWindow: "200k" as unknown as number }, "gpt-provider/bad-str-win"],
    [{ id: "bad-zero-max", maxTokens: 0 }, "gpt-provider/bad-zero-max"],
    [{ id: "bad-float-max", maxTokens: 12.5 }, "gpt-provider/bad-float-max"],
  ])("rejects invalid contextWindow or maxTokens before publication: %o", (badModel, label) => {
    expect(() =>
      createModelRegistry(
        {},
        {
          config: {
            providers: {
              "gpt-provider": { models: [badModel] },
            },
          },
        },
      ),
    ).toThrow(label);
  });

  it("rejects cross-credential or cross-endpoint fallbacks and model-level baseUrl overrides, and compacts or rejects oversized fallback inputs", async () => {
    expect(() =>
      createModelRegistry(
        {
          COPILOT_KEY: "primary-copilot-secret",
          ANTHROPIC_KEY: "fallback-anthropic-secret",
        },
        {
          config: {
            providers: {
              anthropic: {
                baseUrl: "https://anthropic.example.test",
                apiKey: "$ANTHROPIC_KEY",
                api: "anthropic-messages",
                models: [{ id: "claude-opus-5", contextWindow: 200_000 }],
              },
              "github-copilot": {
                baseUrl: "https://copilot.example.test",
                apiKey: "$COPILOT_KEY",
                api: "openai-responses",
                models: [{ id: "gpt-6.1-terra", contextWindow: 400_000, fallback: "claude-opus-5" }],
              },
            },
          },
        },
      ),
    ).toThrow("cannot use fallback 'claude-opus-5' across different baseUrl or apiKey credentials");

    expect(() =>
      createModelRegistry(
        {},
        {
          config: {
            providers: {
              "github-copilot": {
                models: [{ id: "bad-url", baseUrl: "$MISSING_MODEL_URL" } as any],
              },
            },
          },
        },
      ),
    ).toThrow("cannot override baseUrl");

    // Same-gateway recovery compacts a 210k multi-turn transcript below the 200k fallback window,
    // and rejects an oversized uncompactable last message (>200k) before streaming!
    const registry = createModelRegistry({
      MODEL_BASE_URL: "https://gateway.example.test",
      MODEL_API_KEY: "shared-gateway-key",
    });
    const seenCalls: Array<{ modelId: string; msgCount: number }> = [];
    const wrapped = withGithubCopilotIdeTokenRecovery((model, ctx) => {
      seenCalls.push({ modelId: model.id, msgCount: ctx.messages.length });
      const stream = createAssistantMessageEventStream();
      if (model.id === "gpt-6.1-terra") {
        queueMicrotask(() => {
          stream.push({
            type: "error",
            reason: "error",
            error: {
              role: "assistant",
              content: [],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: "error",
              errorMessage: "Github_copilotException - IDE token expired: unauthorized: token expired",
              timestamp: Date.now(),
            },
          });
          stream.end();
        });
      } else {
        queueMicrotask(() => {
          const doneMsg = {
            role: "assistant" as const,
            content: [{ type: "text" as const, text: "recovered" }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input: 10,
              output: 5,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 15,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop" as const,
            timestamp: Date.now(),
          };
          stream.push({ type: "done", reason: "stop", message: doneMsg });
          stream.end(doneMsg);
        });
      }
      return stream;
    });

    const primary = registry["gpt-6.1-terra"]!;
    const longChunk = "word ".repeat(31_500); // ~52.5k estimated tokens per message -> ~210k across 4 messages
    const multiTurnMessages = [
      { role: "user" as const, content: longChunk, timestamp: 1 },
      { role: "assistant" as const, content: [{ type: "text" as const, text: longChunk }], timestamp: 2 },
      { role: "user" as const, content: longChunk, timestamp: 3 },
      {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: longChunk }],
        usage: {
          input: 210_000,
          output: 500,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 210_500,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        timestamp: 4,
      },
    ];
    const okMsg = await wrapped(primary, { messages: multiTurnMessages as any }, { apiKey: primary.apiKey }).result();
    expect(okMsg.stopReason).toBe("stop");
    expect(seenCalls).toHaveLength(2);
    expect(seenCalls[1]?.modelId).toBe("claude-opus-5");
    expect(seenCalls[1]?.msgCount).toBeLessThan(multiTurnMessages.length);
    expect(multiTurnMessages).toHaveLength(4);

    // Reject unverified endpoints, option-only credentials, and mismatched supplied apiKey without calling fallback!
    for (const badCase of [
      {
        label: "missing baseUrl",
        model: { ...primary, baseUrl: "", fallbackModel: { ...primary.fallbackModel!, baseUrl: "" } },
        opts: { apiKey: primary.apiKey },
      },
      {
        label: "option-only credential",
        model: {
          ...primary,
          apiKey: undefined,
          fallbackModel: { ...primary.fallbackModel!, apiKey: undefined },
        },
        opts: { apiKey: "option-only-secret" },
      },
      {
        label: "mismatched supplied apiKey",
        model: primary,
        opts: { apiKey: "different-supplied-secret" },
      },
    ]) {
      seenCalls.length = 0;
      const res = await wrapped(
        badCase.model as any,
        { messages: [{ role: "user" as const, content: "hi", timestamp: 1 }] as any },
        badCase.opts,
      ).result();
      expect(res.stopReason, badCase.label).toBe("error");
      expect(res.errorMessage, badCase.label).toContain("verified streaming credential");
      expect(seenCalls, badCase.label).toHaveLength(1);
    }

    // Oversized single newest user message (>200k tokens) cannot fit in fallback window -> rejected before streaming!
    seenCalls.length = 0;
    const hugeLastMsg = [{ role: "user" as const, content: "x".repeat(650_000), timestamp: 1 }];
    const blockedMsg = await wrapped(
      primary,
      { systemPrompt: "System instructions", messages: hugeLastMsg as any },
      { apiKey: primary.apiKey },
    ).result();
    expect(blockedMsg.stopReason).toBe("error");
    expect(blockedMsg.errorMessage).toContain("exceeds claude-opus-5 context window");
    expect(seenCalls).toEqual([{ modelId: "gpt-6.1-terra", msgCount: 1 }]);
  });

  it("isolates default MODEL_API_KEY from custom external baseUrl providers and preserves full default-models.json compat & cost tiers", () => {
    const isolated = createModelRegistry(
      { MODEL_BASE_URL: "http://local-gw:4000", MODEL_API_KEY: "secret-gw-token" },
      {
        config: {
          providers: {
            "external-unkeyed": {
              baseUrl: "https://external.example.test/v1",
              models: [{ id: "ext-model" }],
            },
          },
        },
      },
    );
    expect(isolated["ext-model"]?.apiKey).toBe("not-needed");

    const defaults = createModelRegistry({ MODEL_BASE_URL: "http://local-gw:4000", MODEL_API_KEY: "gw-key" });
    expect(defaults["claude-opus-4.7"]?.compat).toMatchObject({
      forceAdaptiveThinking: true,
      supportsTemperature: false,
    });
    expect(defaults["gemini-3.1-pro-preview"]?.compat).toMatchObject({
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
    });
    expect(defaults["gpt-5.4"]?.cost.tiers).toMatchObject([
      { inputTokensAbove: 272_000, input: 5, output: 22.5, cacheRead: 0.5, cacheWrite: 0 },
    ]);
    expect(defaults["gpt-5.5"]?.cost.tiers).toMatchObject([
      { inputTokensAbove: 272_000, input: 10, output: 45, cacheRead: 1, cacheWrite: 0 },
    ]);
  });
});
