import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { createModelRegistry, type ModelsJsonConfig } from "@may-agent/sdk/runtime";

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
  it("hardcodes zero models in Host code when models.json is absent", () => {
    const emptyShared = mkdtempSync(join(tmpdir(), "may-empty-models-"));
    try {
      expect(createModelRegistry({}, { sharedRoot: emptyShared })).toEqual({});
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
});
