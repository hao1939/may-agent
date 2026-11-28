import { describe, expect, it } from "bun:test";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { createModelRegistry } from "@may-agent/sdk/runtime";

describe("model registry", () => {
  it("routes models through the configured endpoint with canonical model names", () => {
    const registry = createModelRegistry({
      MODEL_BASE_URL: "http://model-endpoint:4000",
      MODEL_API_KEY: "endpoint-key",
    });

    expect(registry["gpt-5.6-sol"]?.baseUrl).toBe("http://model-endpoint:4000");
    expect(registry["gpt-6-astra"]).toMatchObject({
      id: "gpt-6-astra",
      baseUrl: "http://model-endpoint:4000",
      apiKey: "endpoint-key",
      contextWindow: 400_000,
    });
    expect(registry["gpt-6-astra"]?.fallbackModel).toBeUndefined();
    expect(registry["gemini-4-argon"]).toMatchObject({
      id: "gemini-4-argon",
      api: "openai-responses",
      baseUrl: "http://model-endpoint:4000",
      apiKey: "endpoint-key",
      contextWindow: 200_000,
    });
    expect(registry["gemini-4-carbon"]).toMatchObject({
      id: "gemini-4-carbon",
      name: "Gemini 4 Carbon",
      api: "openai-responses",
      baseUrl: "http://model-endpoint:4000",
      apiKey: "endpoint-key",
      contextWindow: 200_000,
    });
    expect(registry["gemini-4-carbon"]?.fallbackModel).toBe(registry["claude-opus-5"]);
    expect(registry["gemini-4-neon"]).toMatchObject({
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      api: "openai-responses",
      baseUrl: "http://model-endpoint:4000",
      apiKey: "endpoint-key",
      contextWindow: 200_000,
    });
    expect(registry["gemini-4-neon"]?.fallbackModel).toBe(registry["claude-opus-5"]);
    expect(registry["gemini-4-hydrogen"]).toMatchObject({
      id: "gemini-4-hydrogen",
      name: "Gemini 4 Hydrogen",
      api: "openai-responses",
      contextWindow: 200_000,
    });
    expect(registry["gpt-6.1-terra"]).toMatchObject({
      id: "gpt-6.1-terra",
      api: "openai-responses",
      baseUrl: "http://model-endpoint:4000",
      apiKey: "endpoint-key",
      contextWindow: 400_000,
    });
    expect(registry["gpt-6.1-terra"]?.fallbackModel).toBe(registry["claude-opus-5"]);
    expect(registry["gpt-6.1-sol"]).toMatchObject({
      id: "gpt-6.1-sol",
      baseUrl: "http://model-endpoint:4000",
      apiKey: "endpoint-key",
      contextWindow: 400_000,
    });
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
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    });
    expect(registry["gpt-6.2-sol"]?.fallbackModel).toBeUndefined();
    expect(registry["gpt-5.6-sol"]?.apiKey).toBe("endpoint-key");
    expect(registry["claude-opus-5"]?.id).toBe("claude-opus-5");
    expect(registry["claude-opus-5"]?.contextWindow).toBe(200_000);
    expect(registry["gpt-5.2"]).toBeUndefined();
    expect(registry["kimi-k2.5"]).toBeUndefined();
    expect(registry["gpt-5.4"]?.contextWindow).toBe(400_000);
    expect(registry["gpt-5.5"]?.contextWindow).toBe(400_000);
    expect(registry["gpt-5.6-sol"]?.contextWindow).toBe(400_000);
    expect(registry["claude-opus-4.7"]?.contextWindow).toBe(200_000);
    expect(registry["gemini-3.1-pro-preview"]).toMatchObject({
      id: "gemini-3.1-pro-preview",
      api: "openai-completions",
      provider: "github-copilot",
      baseUrl: "http://model-endpoint:4000",
      apiKey: "endpoint-key",
      contextWindow: 200_000,
      maxTokens: 64_000,
      reasoning: true,
      input: ["text", "image"],
      compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false },
    });
    expect(registry["claude-opus-4.7"]?.id).toBe("claude-opus-4.7");
    for (const [name, model] of Object.entries(registry)) expect(name).toBe(model.id);
  });

  it("uses local no-auth endpoint defaults without inventing a DeepSeek route", () => {
    const registry = createModelRegistry({});

    expect(registry["gpt-5.6-sol"]?.baseUrl).toBe("http://localhost:4000");
    expect(registry["claude-opus-5"]?.apiKey).toBe("not-needed");
    expect(registry["deepseek-v4-flash"]).toBeUndefined();
  });

  it("registers DeepSeek only with its complete independent route", () => {
    const registry = createModelRegistry({
      MODEL_BASE_URL: "http://shared-endpoint:4000",
      MODEL_API_KEY: "shared-key",
      DEEPSEEK_BASE_URL: "https://deepseek.example.test/v1",
      DEEPSEEK_API_KEY: "deepseek-key",
    });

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
    expect(registry["deepseek-v4-flash"]?.fallbackModel).toBeUndefined();
    expect(Number.isNaN(registry["deepseek-v4-flash"]?.cost.input)).toBe(true);
    expect(registry["gpt-5.6-sol"]?.baseUrl).toBe("http://shared-endpoint:4000");
  });

  it("rejects partial DeepSeek configuration without exposing its value", () => {
    expect(() => createModelRegistry({ DEEPSEEK_BASE_URL: "https://deepseek.example.test/v1" })).toThrow(
      "requires both DEEPSEEK_BASE_URL and DEEPSEEK_API_KEY",
    );
    expect(() => createModelRegistry({ DEEPSEEK_API_KEY: "private-value" })).toThrow(
      "requires both DEEPSEEK_BASE_URL and DEEPSEEK_API_KEY",
    );
  });

  it("preserves optional tool fields in configured Responses requests", async () => {
    const registry = createModelRegistry({
      MODEL_BASE_URL: "http://127.0.0.1:9",
      DEEPSEEK_BASE_URL: "http://127.0.0.1:10/v1",
      DEEPSEEK_API_KEY: "synthetic-unused",
    });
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
    for (const name of ["gpt-5.4", "gpt-5.5", "gpt-5.6-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-sol", "gemini-4-argon", "gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen", "deepseek-v4-flash"]) {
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
            // Exercise the real provider serialization without a model, network
            // request, credentials or simulated successful model result.
            throw new Error("payload-captured-no-network");
          },
        },
      );
      const result = await response.result();
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toContain("payload-captured-no-network");
      const request = payload as { tools?: unknown[]; input: Array<{ type?: string; tools?: unknown[] }> };
      // Pi 1.5 declares tools in the transcript for models supporting dynamic
      // additions; other endpoints retain the top-level tools field.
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

  it("loads declarative pi-style shared/models.json without Host code changes", async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const sharedRoot = mkdtempSync(join(tmpdir(), "may-models-json-"));
    try {
      writeFileSync(
        join(sharedRoot, "models.json"),
        JSON.stringify({
          providers: {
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
