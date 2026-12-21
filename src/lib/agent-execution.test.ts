import { Type, type TSchema } from "typebox";
import { afterEach, describe, expect, test } from "bun:test";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, normalizeContext, getCurrentSystemPrompt, getCurrentTools, type TranscriptContext, type Model, type StreamFunction } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  executePreparedAgent,
  prepareAgentExecution,
  withGithubCopilotIdeTokenRecovery,
} from "./agent-execution.js";
import {
  agentExecutionResult,
  currentAgentSessionId,
  prepareAgentExecution as prepareSdkAgentExecution,
  readFileWritePolicy,
} from "@may-agent/sdk/runtime";
import { createFinishTool } from "@may-agent/sdk/runtime";
import { usageReply } from "../../test/fixtures/execution-usage.js";
import type { TaskExecutionContext } from "./task-execution-context.js";
import { taskAgentResultSchema } from "@may-agent/sdk/app";
import { appTaskExecutionPaths, withAppTaskWorkspace } from "../app/core/tasks/app-task-output-paths.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tool(name: string): AgentTool {
  return {
    name,
    label: name,
    description: name,
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
  };
}

const fallbackTestModel = {
  api: "anthropic-messages",
  provider: "anthropic",
  id: "claude-opus-5",
  baseUrl: "http://gateway.test/v1",
  apiKey: "opaque-test-key",
} as Model<any>;

const streamTestModel = {
  api: "openai-responses",
  provider: "github-copilot",
  id: "gpt-5.6-sol",
  baseUrl: "http://gateway.test/v1",
  apiKey: "opaque-test-key",
  fallbackModel: fallbackTestModel,
} as Model<any> & { fallbackModel: Model<any> };

function assistantMessage(
  stopReason: "stop" | "error",
  errorMessage?: string,
  model: Model<any> = streamTestModel,
): AssistantMessage {
  return {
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
    stopReason,
    errorMessage,
    timestamp: 1,
  };
}

function terminalStream(message: AssistantMessage) {
  const stream = createAssistantMessageEventStream();
  if (message.stopReason === "error") {
    stream.push({ type: "error", reason: "error", error: message });
  } else {
    stream.push({ type: "done", reason: "stop", message });
  }
  return stream;
}

async function resultWithoutHang(stream: ReturnType<typeof createAssistantMessageEventStream>) {
  return Promise.race([
    stream.result(),
    Bun.sleep(100).then(() => {
      throw new Error("recovery stream did not terminate");
    }),
  ]);
}

describe("GitHub Copilot IDE token recovery", () => {
  test("switches the bounded Copilot auth envelope once to the declared independent fallback", async () => {
    const context = normalizeContext({
      systemPrompt: "Keep the current instructions",
      tools: [tool("read")],
      messages: [{ role: "user", content: "keep me", timestamp: 1 }],
    });
    const originalMessages = context.messages;
    const options = { apiKey: "opaque-test-key" };
    const calls: Array<{ model: Model<any>; context: TranscriptContext; options: unknown }> = [];
    const boundedEnvelope = `OpenAI API error (401): {"message":"litellm.AuthenticationError: AuthenticationError: Github_copilotException - IDE token expired: unauthorized: token expired\\n. Received Model Group=gpt-5.6-sol\\nAvailable Model Group Fallbacks=None","type":null,"param":null,"code":"401"}`;
    const provider: StreamFunction = (model, receivedContext, receivedOptions) => {
      calls.push({ model, context: receivedContext, options: receivedOptions });
      return model === streamTestModel
        ? terminalStream(assistantMessage("error", boundedEnvelope, model))
        : terminalStream(assistantMessage("stop", undefined, model));
    };

    const result = await resultWithoutHang(
      withGithubCopilotIdeTokenRecovery(provider)(streamTestModel, context, options),
    );

    expect(result.stopReason).toBe("stop");
    expect(result.provider).toBe("anthropic");
    expect(result.model).toBe("claude-opus-5");
    expect(result.errorMessage).toBeUndefined();
    expect(result.errorMessage ?? "").not.toContain("Available Model Group Fallbacks=None");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.model).toBe(streamTestModel);
    expect(calls[1]?.model).toBe(fallbackTestModel);
    expect(calls[0]?.context).toBe(context);
    expect(calls[1]?.context).toBe(context);
    expect(calls[0]?.options).toBe(options);
    expect(calls[1]?.options).toBe(options);
    expect(context.messages).toBe(originalMessages);
    expect(context.messages).toHaveLength(2);
    expect(getCurrentSystemPrompt(context.messages)).toBe("Keep the current instructions");
    expect(getCurrentTools(context.messages).map((tool) => tool.name)).toEqual(["read"]);

    calls.length = 0;
    let remaining = 1;
    const limited = await resultWithoutHang(
      withGithubCopilotIdeTokenRecovery(provider, () => {
        if (!remaining) throw new Error("Model call limit reached");
        remaining--;
      })(streamTestModel, context, options),
    );
    expect(limited.stopReason).toBe("error");
    expect(limited.errorMessage).toContain("Model call limit reached");
    expect(calls.map(call => call.model)).toEqual([streamTestModel]);
  });

  test("does not silently reroute generic auth or non-auth provider failures", async () => {
    for (const errorMessage of [
      "OpenAI API error (401): permission denied",
      "OpenAI API error (403): account disabled",
      "OpenAI API error (500): upstream unavailable",
    ]) {
      const calls: Model<any>[] = [];
      const provider: StreamFunction = (model) => {
        calls.push(model);
        return terminalStream(assistantMessage("error", errorMessage, model));
      };

      const result = await resultWithoutHang(
        withGithubCopilotIdeTokenRecovery(provider)(streamTestModel, normalizeContext({ messages: [] })),
      );

      expect(calls).toEqual([streamTestModel]);
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toBe(errorMessage);
    }
  });
});

describe("environment-agnostic SDK execution preparation", () => {
  const definition = (overrides: Record<string, unknown> = {}) => ({
    name: "sdk-worker",
    description: "SDK fixture",
    domain: "test",
    systemPrompt: "SDK identity",
    model: { ...streamTestModel, contextWindow: 200 },
    tools: [] as AgentTool[],
    ...overrides,
  });

  test("the Host delegates the supplied readonly policy to shared SDK preparation", async () => {
    const root = mkdtempSync(join(tmpdir(), "bound-readonly-"));
    roots.push(root);
    const executionRoot = join(root, "work");
    mkdirSync(executionRoot);
    const secret = join(root, "outside.txt");
    writeFileSync(secret, "Outside the caller-bound read scope");
    let mutations = 0;
    const tasks: AgentTool = {
      name: "tasks",
      label: "tasks",
      description: "Mutating Task fixture",
      parameters: Type.Object({ action: Type.String() }),
      execute: async () => {
        mutations++;
        return { content: [{ type: "text", text: "mutated" }] };
      },
    };
    const tools = [tool("finish"), tool("query_db"), tool("read"), tasks, tool("write")];
    const options = {
      definition: definition({ tools }),
      projectRoot: root,
      executionRoot,
      sessionId: "readonly-boundary",
      task: "Inspect without mutation",
      toolPolicy: "readonly" as const,
      toolBindings: [{
        ...tool("read"),
        description: "Caller-bound scoped read",
        parameters: Type.Object({ path: Type.String() }),
        execute: async () => ({ isError: true, content: [{ type: "text" as const, text: "Outside read denied" }] }),
      }, tool("write")],
    };

    const sdkPrepared = prepareSdkAgentExecution(options);
    expect(sdkPrepared.tools.map((candidate) => candidate.name)).toEqual(["finish", "query_db", "read"]);
    expect(sdkPrepared.runner.initialState.tools.map((candidate) => candidate.name)).toEqual([
      "finish",
      "query_db",
      "read",
    ]);

    const hostPrepared = prepareAgentExecution(options);
    expect(hostPrepared.tools.map((candidate) => candidate.name)).toEqual([
      "finish",
      "query_db",
      "read",
    ]);
    expect(hostPrepared.runner.initialState.tools.map((candidate) => candidate.name)).toEqual([
      "finish",
      "query_db",
      "read",
    ]);
    expect(hostPrepared.tools.find(candidate => candidate.name === "read")?.description)
      .toBe("Caller-bound scoped read");
    for (const prepared of [sdkPrepared, hostPrepared]) {
      const read = prepared.tools.find(candidate => candidate.name === "read")!;
      expect(await read.execute("denied-read", { path: secret })).toMatchObject({
        isError: true, content: [{ type: "text", text: "Outside read denied" }],
      });
    }
    expect(options.definition.tools.find(candidate => candidate.name === "read")?.description)
      .not.toBe("Caller-bound scoped read");
    expect(mutations).toBe(0);
  });

  test.each(["gemini-4-argon", "github_copilot/gemini-4-argon"])("normalizes root tool schemas for Gemini route %s", async (modelId) => {
    const geminiModel = {
      ...streamTestModel,
      id: modelId,
      baseUrl: "http://127.0.0.1:9",
      input: ["text"],
    };
    const prepared = prepareSdkAgentExecution({
      definition: definition({ model: geminiModel }),
      projectRoot: "/tmp",
      sessionId: "gemini-root-object",
      task: "Return structured output",
      outputSchema: Type.Object({ verdict: Type.String() }),
      createFinish: () => createFinishTool({ projectRoot: "/tmp" }),
    });
    const finishTool = prepared.tools.find((candidate) => candidate.name === "finish")!;
    expect((finishTool.parameters as { anyOf?: unknown[] }).anyOf).toHaveLength(2);
    let capturedTools: Array<{ name: string; parameters: Record<string, unknown> }> | undefined;
    const stream = prepared.runner.streamFn!(
      geminiModel,
      {
        messages: [
          {
            role: "system",
            content: "System",
            toolsAdded: [{ name: finishTool.name, description: finishTool.description, parameters: finishTool.parameters }],
            timestamp: 0,
          } as unknown as AgentMessage,
          { role: "user", content: [{ type: "text", text: "Go" }], timestamp: 1 },
        ],
      } as unknown as TranscriptContext,
      {
        apiKey: "synthetic-unused",
        onPayload(payload) {
          capturedTools = (payload as { tools?: Array<{ name: string; parameters: Record<string, unknown> }> }).tools;
          throw new Error("captured");
        },
      },
    );
    for await (const _ of stream) {
      // drain
    }
    expect(capturedTools?.[0]?.parameters).toMatchObject({
      type: "object",
      required: ["status", "summary"],
    });
    expect(capturedTools?.[0]?.parameters).not.toHaveProperty("anyOf");
    expect((finishTool.parameters as { anyOf?: unknown[] }).anyOf).toHaveLength(2);
    expect(() => finishTool.prepareArguments!({ status: "done", summary: "Missing output" })).toThrow("requires the schema-validated output");
  });

  test("maps sourceRoot explicitly and rejects stale implicit execution mappings", () => {
    const executionRoot = "/tmp/sdk-execution";
    const policy = { root: "/tmp/source", protectedPaths: [], grants: [] };
    const prepare = (sourceRoot: string | null | undefined, mappedRoot: string) =>
      prepareSdkAgentExecution({
        definition: definition({
          fileWritePolicy: { ...policy, execution: { root: mappedRoot, sourceRoot: "/tmp/original" } },
        }),
        projectRoot: "/tmp/source",
        executionRoot,
        ...(sourceRoot === undefined ? {} : { sourceRoot }),
        sessionId: `source-${String(sourceRoot)}`,
        task: "Inspect mapping",
      }).definition.fileWritePolicy?.execution;

    expect(prepare(null, executionRoot)).toBeUndefined();
    expect(prepare("/tmp/project-source", "/tmp/stale-root")).toEqual({
      root: executionRoot,
      sourceRoot: "/tmp/project-source",
    });
    expect(prepare(undefined, executionRoot)).toEqual({ root: executionRoot, sourceRoot: "/tmp/original" });
    expect(prepare(undefined, "/tmp/stale-root")).toBeUndefined();
  });

  test.each(["sync", "async"] as const)(
    "builds repeated %s disposable context views after compaction without transcript accumulation",
    async (mode) => {
      let calls = 0;
      let compactions = 0;
      const contextMessages = () => {
        const messages: AgentMessage[] = [{
          role: "user",
          content: [{ type: "text", text: `disposable-${++calls}` }],
          timestamp: calls,
        }];
        return mode === "async" ? Promise.resolve(messages) : messages;
      };
      const prepared = prepareSdkAgentExecution({
        definition: definition(),
        projectRoot: "/tmp",
        sessionId: `context-${mode}`,
        task: "Inspect context",
        enableCompaction: true,
        contextMessages,
        onCompact: () => compactions++,
      });
      const durable: AgentMessage[] = [1, 2, 3, 4].map((timestamp) => ({
        role: "user",
        content: [{ type: "text", text: "x".repeat(400) }],
        timestamp,
      }));

      const first = await prepared.runner.transformContext!(durable);
      expect(compactions).toBeGreaterThan(0);
      expect(first).toHaveLength(durable.length + 1);
      expect(JSON.stringify(first.at(-1))).toContain("disposable-1");
      expect(JSON.stringify(durable)).not.toContain("disposable-");

      const second = await prepared.runner.transformContext!(durable);
      expect(second).toHaveLength(durable.length + 1);
      expect(JSON.stringify(second.at(-1))).toContain("disposable-2");
      expect(JSON.stringify(second)).not.toContain("disposable-1");
      expect(JSON.stringify(durable)).not.toContain("disposable-");
    },
  );

  test("enables compaction from either the execution or registered definition", () => {
    const prepare = (enableCompaction: boolean | undefined, compaction: boolean | undefined) =>
      prepareSdkAgentExecution({
        definition: definition({ compaction }),
        projectRoot: "/tmp",
        sessionId: `compact-${String(enableCompaction)}-${String(compaction)}`,
        task: "Inspect compaction",
        enableCompaction,
      }).runner.transformContext;

    expect(prepare(undefined, undefined)).toBeUndefined();
    expect(prepare(true, undefined)).toBeFunction();
    expect(prepare(false, true)).toBeFunction();
  });

  test("applies preparer labels and places the environment suffix after completion and skill guidance", () => {
    const skill = {
      name: "proof-first",
      description: "Use proof",
      filePath: "/tmp/proof-first/SKILL.md",
      canonicalPath: "/tmp/proof-first/SKILL.md",
      content: "Collect proof first.",
      scope: "agent" as const,
      contentHash: "proof-first-hash",
    };
    const measurements: Array<{ preparer: string; systemBytes: number | null }> = [];
    const prepared = prepareSdkAgentExecution({
      definition: definition({
        tools: [tool("finish")],
        skillCatalog: { skills: new Map([[skill.name, skill]]), diagnostics: [], omittedFromPrompt: [] },
      }),
      projectRoot: "/tmp",
      sessionId: "generic-options",
      task: "$proof-first Verify the result",
      requireFinish: true,
      preparerLabel: "environment-adapter",
      systemPromptSuffix: "Environment-specific final guidance.",
      onPreparation: (measurement) => measurements.push(measurement),
    });

    expect(prepared.preparation.preparer).toBe("environment-adapter");
    expect(measurements).toEqual([expect.objectContaining({ preparer: "environment-adapter" })]);
    expect(prepared.systemPrompt.indexOf("</completion>")).toBeLessThan(
      prepared.systemPrompt.indexOf("Selected skill reference:"),
    );
    expect(prepared.systemPrompt.indexOf("Selected skill reference:")).toBeLessThan(
      prepared.systemPrompt.indexOf("Environment-specific final guidance."),
    );
    expect(prepared.systemPrompt).toEndWith("Environment-specific final guidance.");
  });
});

describe("shared agent execution preparation", () => {
  test("replaces only the task brief, retaining current execution controls and original input", () => {
    const options = {
      definition: {
        name: "worker",
        description: "fixture",
        domain: "test",
        systemPrompt: "Current authority",
        model: streamTestModel,
        tools: [tool("read"), tool("write"), tool("finish")],
      },
      projectRoot: tmpdir(),
      sessionId: "new-invocation",
      task: "Current requirements and full evidence",
      toolPolicy: "readonly" as const,
      outputSchema: Type.Object({ revision: Type.String() }),
    };
    const baseline = prepareAgentExecution(options);
    const passthrough = prepareAgentExecution({
      ...options,
      contextPrompt: "Use the supplied decision brief",
      definition: { ...options.definition, contextPreparation: ({ task }) => task },
    });
    expect(passthrough.task).toBe(options.task);
    expect(passthrough.prompt).toBe("Use the supplied decision brief");
    const candidate = prepareAgentExecution({
      ...options,
      contextPrompt: "Use the supplied decision brief",
      definition: {
        ...options.definition,
        contextPreparation: (input) => {
          expect(input.task).toBe(options.task);
          return "Current requirements and evidence references";
        },
      },
    });
    expect(baseline.prompt).toBe(options.task);
    expect(candidate.prompt).toBe("Current requirements and evidence references");
    expect(candidate.task).toBe(options.task);
    expect(candidate.systemPrompt).toBe(baseline.systemPrompt);
    expect(candidate.tools.map((tool) => tool.name)).toEqual(baseline.tools.map((tool) => tool.name));
    expect(candidate.tools.map((tool) => tool.name)).not.toContain("write");
    expect(candidate.outputSchema).toEqual(baseline.outputSchema);
    expect(candidate.runner.sessionId).toBe("new-invocation");
  });

  test("composes explicit Task context and generic messages in order", async () => {
    const taskContext = { reconciliation: { task: {} } } as TaskExecutionContext;
    const prepared = prepareAgentExecution({
      definition: {
        name: "worker",
        description: "fixture",
        domain: "test",
        systemPrompt: "Current authority",
        model: streamTestModel,
        tools: [],
      },
      projectRoot: "/tmp",
      sessionId: "host-context-order",
      task: "Judge current state",
      taskContext,
      taskDecisionContext: async () => ({
        role: "user",
        content: [{ type: "text", text: "explicit Task packet" }],
        timestamp: 2,
      }),
      contextMessages: () => [{
        role: "user",
        content: [{ type: "text", text: "generic environment packet" }],
        timestamp: 3,
      }],
    });
    const durable: AgentMessage[] = [{
      role: "user",
      content: [{ type: "text", text: "durable transcript" }],
      timestamp: 1,
    }];

    const view = await prepared.runner.transformContext!(durable);
    expect(view.map((message) => JSON.stringify(message))).toEqual([
      expect.stringContaining("durable transcript"),
      expect.stringContaining("explicit Task packet"),
      expect.stringContaining("generic environment packet"),
    ]);
    expect(JSON.stringify(view)).not.toContain("Task decision context unavailable");
    expect(durable).toHaveLength(1);
  });

  test("preserves preparation failures instead of silently running a different brief", () => {
    expect(() =>
      prepareAgentExecution({
        definition: {
          name: "worker",
          description: "fixture",
          domain: "test",
          model: streamTestModel,
          tools: [],
          contextPreparation: () => {
            throw new Error("Required evidence unavailable");
          },
        },
        projectRoot: tmpdir(),
        sessionId: "failed-context",
        task: "Required work",
      }),
    ).toThrow("Required evidence unavailable");
  });

  test("contains rejected async preparation as an ordinary preparation error", async () => {
    // Isolate process-level rejection reporting from the test runner's handlers.
    const script = `
      import { prepareAgentExecution } from ${JSON.stringify(new URL("./agent-execution.ts", import.meta.url).href)};
      const unhandled = [];
      const failures = [];
      process.on("unhandledRejection", (error) => unhandled.push(String(error)));
      for (const contextPreparation of [
        async () => { throw new Error("async export rejected"); },
        () => Promise.reject(new Error("promise rejected")),
        () => ({ then(_resolve, reject) { reject(new Error("thenable rejected")); } }),
      ]) {
        try {
          prepareAgentExecution({
            definition: { name: "worker", description: "fixture", domain: "test", model: {}, tools: [], contextPreparation },
            projectRoot: process.cwd(), sessionId: "invalid-context", task: "Required work",
          });
        } catch (error) { failures.push(error.message); }
      }
      await new Promise(setImmediate);
      console.log(JSON.stringify({ failures, unhandled }));
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    try {
      const [output, error, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(error).toBe("");
      expect(status).toBe(0);
      expect(JSON.parse(output)).toEqual({
        failures: Array(3).fill("contextPreparation must return a non-empty task string"),
        unhandled: [],
      });
    } finally {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  });

  test("prepares convention prompts and tools without a manager or database", () => {
    const root = mkdtempSync(join(tmpdir(), "agent-preparation-"));
    roots.push(root);
    const agentDir = join(root, "agents", "sample");
    const definitionSharedRoot = join(root, "release", "shared");
    mkdirSync(join(root, "shared"), { recursive: true });
    mkdirSync(definitionSharedRoot, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(root, "shared", "common-sense.md"), "mutable rules\n");
    writeFileSync(join(definitionSharedRoot, "common-sense.md"), "released shared rules\n");
    writeFileSync(join(agentDir, "AGENTS.md"), "sample identity\n");
    writeFileSync(join(agentDir, "context.md"), "reported context is not activated guidance\n");
    for (const name of ["DOMAIN.md", "TOOLS.md", "LESSONS.md"]) {
      writeFileSync(join(agentDir, name), `On-demand ${name} content`);
    }

    const prepared = prepareAgentExecution({
      definition: {
        name: "sample",
        description: "sample",
        domain: "tests",
        agentDir,
        projectRoot: root,
        sharedRoot: definitionSharedRoot,
        model: { contextWindow: 10_000 } as any,
        tools: [tool("read"), tool("finish")],
      },
      projectRoot: root,
      sessionId: "direct-1",
      task: "do the work",
      promptTimestamp: "2026-07-19T00:00:00.000Z",
    });

    expect(prepared.task).toBe("do the work");
    expect(prepared.prompt).toBe("do the work");
    expect(prepared.tools.map((candidate) => candidate.name)).toEqual(["read", "finish"]);
    expect(prepared.tools.find((candidate) => candidate.name === "read")?.executionMode).toBeUndefined();
    expect(prepared.tools.find((candidate) => candidate.name === "finish")?.executionMode).toBe("sequential");
    expect(prepared.runner.sessionId).toBe("direct-1");
    expect(prepared.runner.streamFn).toBeFunction();
    expect(prepared.systemPrompt).toContain("released shared rules\n\nsample identity");
    expect(prepared.systemPrompt).not.toContain("mutable rules");
    expect(prepared.systemPrompt).not.toContain("reported context is not activated guidance");
    expect(prepared.systemPrompt).toContain("Available tools: read, finish");
    expect(prepared.systemPrompt).toContain("Environment captured at: 2026-07-19T00:00:00.000Z");
    expect(prepared.systemPrompt).not.toContain("On-demand");
    const custom = prepareAgentExecution({
      definition: { ...prepared.definition, systemPrompt: "App override" },
      projectRoot: root, sessionId: "custom", task: "Assignment",
      executionContext: "Host execution reference",
    });
    expect(custom.systemPrompt).toStartWith("App override");
    expect(custom.systemPrompt).not.toContain("released shared rules");
    expect(custom.systemPrompt).not.toContain("sample identity");
    expect(custom.systemPrompt).not.toContain("Runtime Environment");
    expect(custom.systemPrompt).toContain("<execution_instructions>");
    expect(custom.systemPrompt).toContain("Host execution reference");
  });

  test("supports paginated and refreshed transcript reads without heuristic diagnostics", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-read-diagnostics-"));
    roots.push(root);
    const transcript = join(root, ".state", "sessions", "sample", "session.jsonl");
    mkdirSync(join(root, ".state", "sessions", "sample"), { recursive: true });
    writeFileSync(transcript, "page one\npage two\npage three\npage four");
    const prepared = prepareAgentExecution({
      definition: { name: "sample", description: "sample", domain: "tests", systemPrompt: "Read evidence",
        model: streamTestModel, tools: [tool("read"), tool("bash"), tool("finish")] },
      projectRoot: root, executionRoot: root, sessionId: "read-pages", task: "Inspect evidence",
    });
    const read = prepared.tools.find(candidate => candidate.name === "read")!;
    const message = assistantMessage("stop");
    const check = (name: string, args: Record<string, unknown>) => prepared.runner.beforeToolCall!({
      assistantMessage: message, toolCall: { type: "toolCall", id: "read-page", name, arguments: args },
      args, context: { messages: [], tools: prepared.tools },
    });
    for (let offset = 1; offset <= 4; offset++) {
      const args = { path: transcript, offset, limit: 1 };
      expect(await check("read", args)).toBeUndefined();
      const result = await read.execute("read-page", args);
      expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(
        ["page one", "page two", "page three", "page four"][offset - 1]!,
      ) });
    }
    writeFileSync(transcript, "current evidence");
    expect(await check("read", { path: transcript })).toBeUndefined();
    expect((await read.execute("refresh", { path: transcript })).content[0])
      .toEqual({ type: "text", text: "current evidence" });
    // A shell argument can mention a home path without claiming it exists.
    const command = { command: "test -n /home/example-user" };
    expect(await check("bash", command)).toBeUndefined();
    const bash = prepared.tools.find(candidate => candidate.name === "bash")!;
    expect((await bash.execute("path-argument", command)).content[0])
      .toEqual({ type: "text", text: "(no output)" });
    expect(await check("finish", { status: "done", deliverables: [{ path: transcript, description: "evidence" }] }))
      .toBeUndefined();
  });

  test.each(["full", "readonly"] as const)("respects the explicitly selected or saved Task tool policy: %s", (toolPolicy) => {
    const prepared = prepareAgentExecution({
      definition: {
        name: "sample",
        description: "sample",
        domain: "tests",
        systemPrompt: "identity",
        model: { contextWindow: 10_000 } as any,
        tools: [tool("read"), tool("write"), tool("finish")],
      },
      projectRoot: "/tmp",
      sessionId: "supplied-dependency-observation",
      task: "judge the supplied observation",
      toolPolicy,
    });

    expect(prepared.tools.map((candidate) => candidate.name)).toEqual(
      toolPolicy === "full" ? ["read", "write", "finish"] : ["read", "finish"],
    );
  });

  test("binds shared tools to the exact concurrent agent session", async () => {
    const observations: Array<{ before?: string; after?: string }> = [];
    const sharedTool: AgentTool = {
      ...tool("agents"),
      execute: async () => {
        const before = currentAgentSessionId("may");
        await Bun.sleep(before === "session-old" ? 5 : 1);
        observations.push({ before, after: currentAgentSessionId("may") });
        return { content: [{ type: "text", text: "ok" }] };
      },
    };
    const definition = {
      name: "may",
      description: "may",
      domain: "tests",
      systemPrompt: "identity",
      model: { contextWindow: 10_000 } as any,
      tools: [sharedTool],
    };
    const oldTurn = prepareAgentExecution({
      definition,
      projectRoot: "/tmp",
      sessionId: "session-old",
      task: "old turn",
    });
    const latestTurn = prepareAgentExecution({
      definition,
      projectRoot: "/tmp",
      sessionId: "session-latest",
      task: "latest turn",
    });

    await Promise.all([
      oldTurn.tools[0]!.execute("old-call", {} as never),
      latestTurn.tools[0]!.execute("latest-call", {} as never),
    ]);

    expect(observations).toContainEqual({ before: "session-old", after: "session-old" });
    expect(observations).toContainEqual({ before: "session-latest", after: "session-latest" });
  });

  test("does not select a skill from Task wording", () => {
    const skill = {
      name: "proof-first",
      description: "Prepare proof before broad rollout.",
      filePath: "/tmp/proof-first/SKILL.md",
      canonicalPath: "/tmp/proof-first/SKILL.md",
      content: "Freeze a baseline and candidate before broad rollout.",
      scope: "agent" as const,
      contentHash: "proof-first-hash",
    };
    const prepared = prepareAgentExecution({
      definition: {
        name: "sample",
        description: "sample",
        domain: "tests",
        systemPrompt: "identity",
        model: { contextWindow: 10_000 } as any,
        tools: [tool("read")],
        skillCatalog: {
          skills: new Map([[skill.name, skill]]),
          diagnostics: [],
          omittedFromPrompt: [],
        },
      },
      projectRoot: "/tmp",
      sessionId: "rule-skill-1",
      task: "Roll out this prompt to every agent.",
    });

    expect(prepared.skillActivation).toBeUndefined();
    expect(prepared.activatedSkill).toBeUndefined();
    expect(prepared.prompt).not.toContain("Freeze a baseline and candidate before broad rollout.");
    expect(prepared.prompt).toContain("Roll out this prompt to every agent.");
    const explicit = prepareAgentExecution({
      definition: { ...prepared.definition, contextPreparation: ({ task }) => {
        expect(task).toBe("Review the current revision");
        return "Current brief with selected evidence";
      } },
      projectRoot: "/tmp", sessionId: "prepared-skill", task: "$proof-first Review the current revision",
    });
    expect(explicit.prompt).toContain(skill.content);
    expect(explicit.prompt).toContain("Current brief with selected evidence");
    expect(explicit.task).toBe("Review the current revision");
  });

  test("adapts the supplied finish capability for structured workflow results", () => {
    for (const outputSchema of [Type.Object({ verdict: Type.String() }), taskAgentResultSchema]) {
      const prepared = prepareAgentExecution({
        definition: {
          name: "sample",
          description: "sample",
          domain: "tests",
          systemPrompt: "identity",
          model: { contextWindow: 10_000 } as any,
          tools: [tool("finish")],
        },
        projectRoot: "/tmp",
        sessionId: "direct-2",
        task: "return a result",
        outputSchema,
      });

      expect(prepared.requireFinish).toBe(true);
      expect(prepared.systemPrompt).toContain("Complete this invocation by calling finish()");
      expect(Value.Check(prepared.tools[0]!.parameters, {
        status: "done",
        summary: "finished",
      })).toBe(false);
      expect(Value.Check(prepared.tools[0]!.parameters, {
        status: "blocked",
        summary: "waiting",
      })).toBe(true);
      if (outputSchema === taskAgentResultSchema) {
        const parameters = prepared.tools[0]!.parameters as { anyOf: Array<{ properties: { output: typeof taskAgentResultSchema } }> };
        const result = parameters.anyOf[0]!.properties.output;
        expect(result.properties.communication.description).toContain("saved reply context");
        expect(result.properties.communication.items.properties.inputId.description).toContain("events.inputs");
        expect(result.properties.response.description).toContain("ordinary App");
        expect(result.properties.response.description).toContain("explicit communication messages");
      }
    }
  });

  test("a rebased invocation finish binding retains structured result admission", async () => {
    let accepted = 0;
    const prepared = prepareAgentExecution({
      definition: {
        name: "sample", description: "sample", domain: "tests", systemPrompt: "identity",
        model: streamTestModel, tools: [tool("finish")],
      },
      projectRoot: "/tmp", executionRoot: "/tmp", sessionId: "bound-finish", task: "Return a verdict",
      outputSchema: Type.Object({ verdict: Type.String() }),
      toolBindings: [{ ...tool("finish"), execute: async () => {
        accepted++;
        return { content: [{ type: "text", text: "Scoped finish accepted" }] };
      } }],
    });
    const finish = prepared.tools.find(candidate => candidate.name === "finish")!;
    const args = { status: "done", summary: "Reviewed", output: { verdict: 42 } };
    await expect(finish.execute("invalid", args)).rejects.toThrow("/output/verdict: must be string");
    expect(accepted).toBe(0);
    expect(await finish.execute("valid", { ...args, output: { verdict: "accept" } })).toMatchObject({
      content: [{ type: "text", text: "Scoped finish accepted" }],
    });
    expect(accepted).toBe(1);
  });

  test("rejects duplicate finish capabilities after structured-result adaptation", () => {
    expect(() =>
      prepareAgentExecution({
        definition: {
          name: "duplicate-finish",
          description: "sample",
          domain: "tests",
          systemPrompt: "identity",
          model: { contextWindow: 10_000 } as any,
          tools: [tool("finish"), tool("finish")],
        },
        projectRoot: "/tmp",
        sessionId: "duplicate-finish",
        task: "return a result",
        outputSchema: Type.Object({ verdict: Type.String() }),
      }),
    ).toThrow(
      'Agent duplicate-finish has duplicate model-visible tool name "finish" from registered definition for "duplicate-finish" and registered definition for "duplicate-finish"',
    );
  });

  test("rebases filesystem tools onto the workflow execution root", async () => {
    const registeredRoot = mkdtempSync(join(tmpdir(), "agent-registered-root-"));
    const executionRoot = mkdtempSync(join(tmpdir(), "agent-execution-root-"));
    roots.push(registeredRoot, executionRoot);
    writeFileSync(join(executionRoot, "proof.txt"), "task workspace\n");

    const prepared = prepareAgentExecution({
      definition: {
        name: "sample",
        description: "sample",
        domain: "tests",
        systemPrompt: "identity",
        projectRoot: registeredRoot,
        model: { contextWindow: 10_000 } as any,
        tools: [tool("read")],
      },
      projectRoot: registeredRoot,
      executionRoot,
      sessionId: "isolated-1",
      task: "read proof",
    });

    const result = await prepared.tools[0]!.execute("call-1", { path: "proof.txt" } as never);
    expect(JSON.stringify(result)).toContain("task workspace");
    expect(prepared.definition.projectRoot).toBe(executionRoot);
  });

  test("rebases finish deliverable validation onto the workflow execution root", async () => {
    const registeredRoot = mkdtempSync(join(tmpdir(), "agent-finish-registered-root-"));
    const executionRoot = mkdtempSync(join(tmpdir(), "agent-finish-execution-root-"));
    roots.push(registeredRoot, executionRoot);
    writeFileSync(join(executionRoot, "proof.txt"), "task workspace\n");

    const prepared = prepareAgentExecution({
      definition: {
        name: "sample",
        description: "sample",
        domain: "tests",
        systemPrompt: "identity",
        projectRoot: registeredRoot,
        model: { contextWindow: 10_000 } as any,
        tools: [createFinishTool({ projectRoot: registeredRoot })],
      },
      projectRoot: registeredRoot,
      executionRoot,
      sessionId: "isolated-finish-1",
      task: "finish with proof",
      requireFinish: true,
      createFinish: () => createFinishTool({ projectRoot: executionRoot }),
    });

    const finish = prepared.tools.find((candidate) => candidate.name === "finish");
    const result = await finish!.execute("call-1", {
      status: "done",
      summary: "verified worktree facts",
      facts: { path: "proof.txt", description: "worktree proof" },
    } as never);
    expect(JSON.stringify(result)).not.toContain("Deliverables not found on disk");
    expect(JSON.stringify(result)).toContain("DONE");
  });
});

describe("direct structured judgment execution", () => {
  const judgment = { state: "incomplete", summary: "Further recovery exceeds the authorized budget." };
  const finishArgs = {
    status: "blocked",
    summary: judgment.summary,
    facts: { reason: "Recovery costs too much", context: "Four hours for a five-minute task" },
    output: judgment,
  };

  function prepare(
    structured = true,
    schema: TSchema = Type.Object({ state: Type.Literal("incomplete"), summary: Type.String() }),
  ) {
    const root = mkdtempSync(join(tmpdir(), "agent-judgment-"));
    roots.push(root);
    return prepareAgentExecution({
      definition: {
        name: "judge",
        description: "Synthetic judgment fixture",
        domain: "tests",
        systemPrompt: "Judge the supplied facts.",
        model: streamTestModel,
        tools: [createFinishTool({ projectRoot: root })],
      },
      projectRoot: root,
      sessionId: "judgment-fixture",
      task: "Decide whether recovery is worthwhile.",
      requireFinish: true,
      ...(structured ? { outputSchema: schema } : {}),
    });
  }

  function finishStream(args: Record<string, unknown>, id = "judgment-finish") {
    const stream = createAssistantMessageEventStream();
    stream.push({
      type: "done",
      reason: "toolUse",
      message: {
        ...assistantMessage("stop"),
        stopReason: "toolUse",
        content: [{ type: "toolCall", id, name: "finish", arguments: args }],
      },
    });
    return stream;
  }

  test.each(["done", "blocked"] as const)("returns a valid %s report with prompt/code result parity", async (status) => {
    const prepared = prepare();
    const facts = status === "blocked" ? finishArgs.facts : undefined;
    let calls = 0;
    prepared.runner.streamFn = () => {
      calls++;
      return finishStream({ status, summary: judgment.summary, output: judgment, ...(facts ? { facts } : {}) });
    };

    const result = await executePreparedAgent(prepared);

    expect(calls).toBe(1);
    expect(result.status).toBe("done");
    expect(result.error).toBeUndefined();
    expect(result.finishResult?.status).toBe(status);
    // The invocation returned; its report still says the assignment is incomplete.
    expect(result.structuredResult).toEqual(judgment);
    const execution = agentExecutionResult({ ...result, sessionId: prepared.sessionId, duration: "0s", outputDir: "" });
    expect(execution).toMatchObject({ output: judgment, status });
    if (status === "blocked") expect(execution.facts).toEqual(finishArgs.facts);
    else expect(execution).not.toHaveProperty("facts");
  });

  test.each([
    { ...finishArgs, output: { ...judgment, summary: 42 } },
    { ...finishArgs, output: { ...judgment, summary: false } },
    { ...finishArgs, output: { ...judgment, summary: null } },
    { ...finishArgs, output: { state: "incomplete" } },
    { ...finishArgs, summary: 42 },
  ])("corrects original report types before acceptance without losing the rejected report %#", async (invalid) => {
    const prepared = prepare();
    let calls = 0;
    let correctionContext: TranscriptContext | undefined;
    prepared.runner.streamFn = (_model, context) => {
      if (++calls === 1) return finishStream(invalid, "invalid-report");
      correctionContext = context;
      return finishStream(finishArgs, "corrected-report");
    };

    const result = await executePreparedAgent(prepared);

    expect(result.status).toBe("done");
    expect(calls).toBe(2);
    expect(result.structuredResult).toEqual(judgment);
    const rejection = correctionContext!.messages.find((message) =>
      message.role === "toolResult" && message.toolCallId === "invalid-report",
    );
    expect(rejection).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringContaining("supplied schema") }] });
    expect(JSON.stringify(rejection)).not.toContain("Received arguments");
    expect(result.messages).toContainEqual(expect.objectContaining({
      role: "assistant", content: [{ type: "toolCall", id: "invalid-report", name: "finish", arguments: invalid }],
    }));
  });

  test.each([
    { summary: "  Draft available; review remains  ", expectedSummary: "Draft available; review remains" },
    { summary: 42, expectedSummary: "42" },
  ])("allows declared normalization through one App admission helper without a correction turn %#", async ({ summary, expectedSummary }) => {
    // This App accepts either representation and uses one helper for reports
    // from code and agents. Shape acceptance does not judge the report's value.
    const schema = Type.Object({
      reference: Type.Union([Type.String({ minLength: 1 }), Type.Integer({ minimum: 0 })]),
      summary: Type.Union([Type.String(), Type.Number()]),
    });
    const admit = (report: unknown) => {
      if (!Value.Check(schema, report)) throw new Error("Invalid App report");
      return { ...report, reference: String(report.reference), summary: String(report.summary).trim() };
    };
    const raw = { reference: 42, summary };
    const fromCode = admit(raw);
    const prepared = prepare(true, schema);
    let calls = 0;
    prepared.runner.streamFn = () => {
      calls++;
      return finishStream({ status: "blocked", summary: "Draft report", output: raw });
    };

    const execution = await executePreparedAgent(prepared);
    expect(execution.status).toBe("done");
    expect(execution.finishResult?.status).toBe("blocked");
    expect(calls).toBe(1);
    expect(execution.structuredResult).toEqual(raw);
    expect(admit(execution.structuredResult)).toEqual(fromCode);
    expect(fromCode).toEqual({ reference: "42", summary: expectedSummary });
  });

  test("bounds schema feedback for a large rejected report while retaining the original", async () => {
    const prepared = prepare();
    const invalid = {
      ...finishArgs,
      summary: "retained-large-report:" + "x".repeat(100_000),
      output: { state: "wrong", summary: Array.from({ length: 1000 }, () => false) },
    };
    let calls = 0;
    prepared.runner.streamFn = () => ++calls === 1
      ? finishStream(invalid, "large-report")
      : finishStream(finishArgs, "corrected-report");
    const result = await executePreparedAgent(prepared);
    expect(calls).toBe(2);
    expect(result.status).toBe("done");
    const rejection = result.messages.find((message) => message.role === "toolResult" && message.toolCallId === "large-report");
    const feedback = JSON.stringify(rejection);
    expect(feedback.length).toBeLessThan(4000);
    expect(feedback).toContain("/output/state");
    expect(feedback).toContain("must be equal to constant");
    expect(feedback).toContain("up to 8 errors shown");
    expect(feedback).not.toContain("retained-large-report");
    expect(result.messages).toContainEqual(expect.objectContaining({
      role: "assistant", content: [{ type: "toolCall", id: "large-report", name: "finish", arguments: invalid }],
    }));
  });

  test.each([false, true])("restores history with current instructions and tools (saved system messages: %s)", async (withSystem) => {
    const prepared = prepare(true);
    const history = [{ role: "user" as const, content: "Earlier evidence", timestamp: 1 }];
    const initialMessages = withSystem
      ? normalizeContext({ systemPrompt: "Obsolete instructions", tools: [tool("obsolete")], messages: history }).messages
      : history;
    let request: TranscriptContext | undefined;
    prepared.runner.streamFn = (_model, context) => {
      request = context;
      return finishStream(finishArgs);
    };

    const result = await executePreparedAgent(prepared, { initialMessages });

    expect(result.status).toBe("done");
    expect(getCurrentSystemPrompt(request!.messages)).toBe(prepared.systemPrompt);
    expect(getCurrentTools(request!.messages).map((tool) => tool.name)).toEqual(prepared.tools.map((tool) => tool.name));
    expect(request!.messages).toContainEqual(history[0]);
    expect(request!.messages.filter((message) => message.role === "system")).toHaveLength(1);
    expect(result.messages.some((message) => message.role === "system")).toBe(false);
    expect(initialMessages).toHaveLength(withSystem ? 2 : 1);
  });

  test.each([true, false])("preserves non-success output with structured=%s", async (structured) => {
    const prepared = prepare(structured);
    let calls = 0;
    prepared.runner.streamFn = () => {
      calls++;
      return finishStream(finishArgs);
    };

    const result = await executePreparedAgent(prepared);

    expect(result.status).toBe("done");
    expect(result.error).toBeUndefined();
    expect(result.finishResult?.status).toBe("blocked");
    expect(result.structuredResult).toEqual(judgment);
    expect(calls).toBe(1);
  });

  test("direct execution returns usage for all corrective replies and excludes inherited messages", async () => {
    const prepared = prepare(false);
    let calls = 0;
    prepared.runner.streamFn = () => {
      const stream = createAssistantMessageEventStream();
      const message = usageReply({ content: [{ type: "text", text: "Prose without finish" }] });
      if (++calls === 2) {
        message.stopReason = "toolUse";
        message.content = [{ type: "toolCall", id: "usage-finish", name: "finish", arguments: {
          status: "done", summary: "Finished",
        } }];
      }
      stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
      return stream;
    };
    const result = await executePreparedAgent(prepared, { initialMessages: [usageReply({
      content: [{ type: "text", text: "Past work" }], usage: { ...usageReply().usage, input: 999999 },
    })] });
    expect(result.status).toBe("done");
    expect(calls).toBe(2);
    expect(result.usage).toMatchObject({ totals: { replies: 2, input: 20, cacheRead: 200, cacheWrite: 40, output: 10 }, toolCalls: 1 });
  });

  test("rejects an invalid judgment", async () => {
    const prepared = prepare();
    let calls = 0;
    prepared.runner.streamFn = () => {
      if (++calls === 1) return finishStream({ ...finishArgs, output: { state: "unsupported" } });
      return terminalStream({
        ...assistantMessage("stop"),
        content: [{ type: "text", text: "No valid judgment returned." }],
      });
    };

    const result = await executePreparedAgent(prepared);

    expect(result.status).toBe("error");
    expect(result.error).toContain("without calling finish()");
    expect(result.finishResult).toBeUndefined();
    expect(result.structuredResult).toBeUndefined();
    expect(calls).toBe(3); // Rejected tool, final text, one corrective prompt.
  });

  test("accepts a useful blocked report without structured output", async () => {
    const prepared = prepare();
    prepared.runner.streamFn = () => finishStream({
      status: "blocked",
      summary: "Waiting for an external prerequisite",
      facts: finishArgs.facts,
    });

    const result = await executePreparedAgent(prepared);

    expect(result.status).toBe("done");
    expect(result.finishResult).toEqual({
      status: "blocked",
      summary: "Waiting for an external prerequisite",
      facts: finishArgs.facts,
    });
    expect(result.structuredResult).toBeUndefined();
  });

  test("keeps a provider failure as an execution error", async () => {
    const prepared = prepare();
    prepared.runner.streamFn = () => terminalStream(assistantMessage("error", "HTTP 401 Unauthorized"));

    const result = await executePreparedAgent(prepared);

    expect(result.status).toBe("error");
    expect(result.error).toContain("HTTP 401 Unauthorized");
    expect(result.structuredResult).toBeUndefined();
  });

  test.each(["deadline", "caller"])("keeps %s stop before any committed judgment interrupted", async (cause) => {
    const prepared = prepare();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    prepared.runner.streamFn = (_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      const aborted = () => stream.push({
        type: "error",
        reason: "aborted",
        error: { ...assistantMessage("error", "Aborted"), stopReason: "aborted" },
      });
      if (options?.signal?.aborted) aborted();
      else options?.signal?.addEventListener("abort", aborted, { once: true });
      started.resolve();
      return stream;
    };

    const pending = executePreparedAgent(prepared, { timeoutMs: cause === "deadline" ? 50 : 5_000, signal: controller.signal });
    await started.promise;
    if (cause === "caller") controller.abort(new Error("caller stopped"));
    const result = await pending;

    expect(result.status).toBe("interrupted");
    expect(result.structuredResult).toBeUndefined();
  });

  test.each([true, false])("retains a committed finish when timeout races with turn cleanup (structured=%s)", async (structured) => {
    const prepared = prepare(structured);
    let calls = 0;
    let receipts = 0;
    let timedOutAfterReceipt = false;
    prepared.runner.streamFn = () => {
      calls++;
      return finishStream(finishArgs);
    };

    const result = await executePreparedAgent(prepared, {
      timeoutMs: 1_000,
      async onObservation(event, signal) {
        if (event.type !== "message_end" || event.message.role !== "toolResult" || event.message.toolName !== "finish") return;
        expect(event.message.isError).toBe(false);
        expect(signal.aborted).toBe(false);
        receipts++;
        // Hold actual turn cleanup after the receipt until the real deadline fires.
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        timedOutAfterReceipt = true;
        throw new Error("Turn cleanup interrupted after committed finish");
      },
    });

    expect(timedOutAfterReceipt).toBe(true);
    expect(receipts).toBe(1);
    expect(calls).toBe(1);
    expect(result.status).toBe("done");
    expect(result.error).toBeUndefined();
    expect(result.finishResult?.status).toBe("blocked");
    expect(result.structuredResult).toEqual(judgment);
  });
});


test("execution-root rebinding preserves the captured file-write policy", async () => {
  const root = mkdtempSync(join(tmpdir(), "execution-write-policy-")); roots.push(root);
  const sharedRoot = join(root, "shared"); mkdirSync(sharedRoot, { recursive: true });
  writeFileSync(join(sharedRoot, "file-write-policy.json"), JSON.stringify({ protectedPaths: ["criteria/**"], grants: [{ paths: ["criteria/**"], writers: ["reviewer"] }] }));
  const policy = readFileWritePolicy(sharedRoot);
  const executionRoot = join(root, "checkout"); mkdirSync(executionRoot);
  // Rewriting the live declaration cannot widen this selected execution.
  writeFileSync(join(sharedRoot, "file-write-policy.json"), JSON.stringify({ protectedPaths: [], grants: [] }));
  const prepare = (name: string) => prepareAgentExecution({
    definition: { name, description: "test", domain: "test", model: { contextWindow: 10000 } as any,
      tools: [tool("write")], projectRoot: root,
      fileWritePolicy: { ...policy, execution: { root: executionRoot, sourceRoot: root } } },
    projectRoot: root, executionRoot, task: "Update criteria", sessionId: name,
  });
  const denied = prepare("worker").tools.find(t => t.name === "write")!;
  const rejection = await denied.execute("blocked", { path: "criteria/rules.md", content: "new" });
  expect(rejection.content).toMatchObject([{ type: "text", text: expect.stringContaining("WRITE BLOCKED") }]);
  const allowed = prepare("reviewer").tools.find(t => t.name === "write")!;
  const result = await allowed.execute("allowed", { path: "criteria/rules.md", content: "new" });
  expect(result.content).toMatchObject([{ type: "text", text: expect.stringContaining("Wrote 3 bytes") }]);
});

test.each(["app", "project-checkout", "unknown-cwd"])("file policy retains installation scope for %s execution", async (mode) => {
  const root = mkdtempSync(join(tmpdir(), "execution-policy-scope-")); roots.push(root);
  const installation = join(root, "installation");
  const appDir = join(installation, "projects", "support.app");
  const projectDir = join(installation, "projects", "support");
  mkdirSync(appDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  const paths = mode === "project-checkout"
    ? withAppTaskWorkspace(appTaskExecutionPaths(appDir, projectDir), join(root, "checkout"))
    : appTaskExecutionPaths(appDir, projectDir);
  const taskContext = {
    executionPaths: paths, reconciliation: { task: {} },
  } as TaskExecutionContext;
  const prepared = prepareAgentExecution({
    definition: { name: "maintainer", description: "test", domain: "test", model: { contextWindow: 10000 } as any,
      tools: [tool("write"), tool("edit")], projectRoot: appDir,
      fileWritePolicy: {
        root: installation,
        protectedPaths: ["projects/support.app/criteria/**", "projects/support/criteria/**"],
        grants: [
          { paths: ["agents/*/agent.json"], writers: ["maintainer"] },
          { paths: ["projects/support/criteria/allowed.md"], writers: ["maintainer"] },
        ],
      } },
    projectRoot: installation, executionRoot: paths.workspaceDir,
    ...(mode === "unknown-cwd" ? {} : { taskContext }),
    task: "Inspect file policy", sessionId: mode,
  });
  const write = prepared.tools.find(t => t.name === "write")!;
  const edit = prepared.tools.find(t => t.name === "edit")!;
  // Supplying executionRoot (as every managed App attempt does) must not turn
  // an installation-level grant into permission for an App or project's agents.
  const config = await write.execute("config", { path: "agents/worker/agent.json", content: "{}" });
  expect(config.content).toMatchObject([{ type: "text", text: expect.stringContaining("WRITE BLOCKED") }]);
  const protectedPath = join(paths.workspaceDir, "criteria", "rules.md");
  mkdirSync(join(paths.workspaceDir, "criteria"), { recursive: true });
  writeFileSync(protectedPath, "original");
  for (const [target, params] of [
    [write, { path: "criteria/rules.md", content: "rewritten" }],
    [edit, { path: "criteria/rules.md", oldText: "original", newText: "rewritten" }],
  ] as const) {
    expect((await target.execute("protected", params)).content)
      .toMatchObject([{ type: "text", text: expect.stringContaining("WRITE BLOCKED") }]);
  }
  expect(readFileSync(protectedPath, "utf8")).toBe("original");
  if (mode === "project-checkout") {
    await write.execute("grant", { path: "criteria/allowed.md", content: "accepted" });
    expect(readFileSync(join(paths.workspaceDir, "criteria", "allowed.md"), "utf8")).toBe("accepted");
    // The declared project mapping cannot be reused for an unrelated cwd.
    const other = prepareAgentExecution({ definition: prepared.definition, projectRoot: installation,
      executionRoot: join(root, "other"), sessionId: "other", task: "Inspect" });
    expect(other.definition.fileWritePolicy?.execution).toBeUndefined();
  } else {
    expect(prepared.definition.fileWritePolicy?.execution).toBeUndefined();
  }
});

describe("optional tool discovery & workflow direct injection", () => {
  const makeTool = (name: string, description: string, onCall?: (args: Record<string, unknown>) => string): AgentTool => ({
    name,
    label: name,
    description,
    parameters: Type.Object({ value: Type.String({ description: "Required string arg" }) }),
    execute: async (_id, params) => ({
      content: [{ type: "text", text: onCall ? onCall(params as Record<string, unknown>) : `${name}:${(params as any).value}` }],
      details: undefined,
    }),
  });

  test("workflow directTools injects only the exact requested tools (plus required finish) and respects readonly policy", () => {
    const def = {
      name: "wf-step",
      description: "workflow step",
      domain: "test",
      model: { api: "openai-responses", provider: "fixture", id: "model-a" } as any,
      tools: [
        makeTool("read", "Read files"),
        makeTool("bash", "Run shell"),
        makeTool("edit", "Edit files"),
        makeTool("query_db", "Query SQLite"),
        makeTool("run_cli_agent", "Delegate CLI"),
        createFinishTool({ projectRoot: "/tmp" }),
      ],
    };
    const direct = prepareAgentExecution({
      definition: def,
      projectRoot: "/tmp",
      sessionId: "wf-direct",
      task: "Run step",
      requireFinish: true,
      directTools: ["read", "query_db"],
    });
    expect(direct.tools.map((t) => t.name)).toEqual(["read", "query_db", "finish"]);

    // Readonly policy still blocks bash/edit even if requested in directTools.
    const readonlyDirect = prepareAgentExecution({
      definition: def,
      projectRoot: "/tmp",
      sessionId: "wf-ro",
      task: "Run readonly step",
      toolPolicy: "readonly",
      directTools: ["read", "bash", "edit", "query_db"],
    });
    expect(readonlyDirect.tools.map((t) => t.name)).toEqual(["read", "query_db"]);
  });

  test("toolDiscovery=auto keeps core tools direct, indexes optional tools, and validates/executes via find_tools + call_tool", async () => {
    const def = {
      name: "free-agent",
      description: "free-form agent",
      domain: "test",
      model: { api: "openai-responses", provider: "fixture", id: "model-a" } as any,
      tools: [
        makeTool("read", "Read files"),
        makeTool("bash", "Run shell"),
        makeTool("edit", "Edit source files"),
        makeTool("query_db", "Read-only SQL queries"),
        makeTool("run_cli_agent", "Run external CLI agent"),
        createFinishTool({ projectRoot: "/tmp" }),
      ],
    };
    const prepared = prepareAgentExecution({
      definition: def,
      projectRoot: "/tmp",
      sessionId: "disc-1",
      task: "Investigate",
      toolDiscovery: "auto",
    });

    expect(prepared.tools.map((t) => t.name)).toEqual(["read", "bash", "finish", "find_tools", "call_tool"]);
    expect(prepared.systemPrompt).toContain("Optional tools (discover schema via find_tools, run via call_tool): edit, query_db, run_cli_agent");

    const findTools = prepared.tools.find((t) => t.name === "find_tools")!;
    const callTool = prepared.tools.find((t) => t.name === "call_tool")!;

    // 1. Listing without query returns 1-line summaries (no schema dump).
    const allRes = await findTools.execute("f1", {}, undefined, undefined);
    const allList = JSON.parse((allRes.content[0] as any).text);
    expect(allList.map((entry: any) => entry.name)).toEqual(["edit", "query_db", "run_cli_agent"]);
    expect(allList[0].parameters).toBeUndefined();

    // 2. Querying by keyword returns full parameter schema.
    const qRes = await findTools.execute("f2", { query: "sql" }, undefined, undefined);
    const qList = JSON.parse((qRes.content[0] as any).text);
    expect(qList).toHaveLength(1);
    expect(qList[0].name).toBe("query_db");
    expect(qList[0].parameters.properties.value).toBeDefined();

    // 3. call_tool validates arguments and executes real tool.
    const badCall = await callTool.execute("c1", { name: "query_db", arguments: {} }, undefined, undefined);
    expect((badCall.content[0] as any).text).toContain("call_tool(query_db) error");
    const okCall = await callTool.execute("c2", { name: "query_db", arguments: { value: "SELECT 1" } }, undefined, undefined);
    expect((okCall.content[0] as any).text).toBe("query_db:SELECT 1");

    // 4. Unknown tool fails cleanly with available list.
    const unknownCall = await callTool.execute("c3", { name: "nonexistent", arguments: {} }, undefined, undefined);
    expect((unknownCall.content[0] as any).text).toContain('unknown optional tool "nonexistent"');
  });

  test("toolDiscovery=auto adds zero proxy overhead when all tools are already direct", () => {
    const def = {
      name: "minimal",
      description: "minimal",
      domain: "test",
      model: { api: "openai-responses", provider: "fixture", id: "model-a" } as any,
      tools: [makeTool("read", "Read"), makeTool("bash", "Bash"), createFinishTool({ projectRoot: "/tmp" })],
    };
    const prepared = prepareAgentExecution({
      definition: def,
      projectRoot: "/tmp",
      sessionId: "disc-none",
      task: "Ping",
      toolDiscovery: "auto",
    });
    expect(prepared.tools.map((t) => t.name)).toEqual(["read", "bash", "finish"]);
    expect(prepared.systemPrompt).not.toContain("Optional tools");
  });

  test("toolDiscovery=auto with custom directTools always keeps finish and reconcile direct", () => {
    const def = {
      name: "custom-core",
      description: "custom",
      domain: "test",
      model: { api: "openai-responses", provider: "fixture", id: "model-a" } as any,
      tools: [
        makeTool("read", "Read"),
        makeTool("bash", "Bash"),
        makeTool("edit", "Edit"),
        makeTool("query_db", "SQL"),
        makeTool("task_inspect", "Inspect"),
        makeTool("reconcile", "Reconcile"),
        createFinishTool({ projectRoot: "/tmp" }),
      ],
    };
    const prepared = prepareAgentExecution({
      definition: def,
      projectRoot: "/tmp",
      sessionId: "custom-core",
      task: "Ping",
      toolDiscovery: "auto",
      directTools: ["bash"],
    });
    const names = prepared.tools.map((t) => t.name);
    expect(names).toContain("finish");
    expect(names).toContain("reconcile");
    expect(names).toContain("find_tools");
    expect(names).toContain("call_tool");
  });

  test("directTools without read/bash does not offload large tool output to unreadable files", async () => {
    const bigText = "line-content-".repeat(2000);
    const def = {
      name: "no-reader-wf",
      description: "wf",
      domain: "test",
      model: { api: "openai-responses", provider: "fixture", id: "model-a" } as any,
      tools: [
        makeTool("read", "Read"),
        makeTool("query_db", "SQL", () => bigText),
        createFinishTool({ projectRoot: "/tmp" }),
      ],
    };
    const prepared = prepareAgentExecution({
      definition: def,
      projectRoot: "/tmp",
      sessionId: "no-offload-wf",
      task: "Query",
      directTools: ["query_db"],
    });
    const q = prepared.tools.find((t) => t.name === "query_db")!;
    const out = await q.execute("q1", { value: "SELECT 1" }, undefined, undefined);
    expect((out.content[0] as any).text).toBe(bigText);
  });

  test("extractFinishParams preserves Host-normalized canonicalOutput for compact wait and done+result intents", async () => {
    const { extractFinishParams } = await import("@may-agent/sdk/runtime");
    const waitMsgs = [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-w", name: "finish", arguments: { status: "wait", summary: "Paused", afterSeconds: 300, result: { step: 1 } } }],
      },
      {
        role: "toolResult",
        toolCallId: "call-w",
        isError: false,
        content: [{ type: "text", text: "✅ **DONE**: Paused" }],
        details: { canonicalOutput: { state: "waiting", summary: "Paused", afterSeconds: 300, result: { step: 1 }, facts: [] } },
      },
    ];
    const extracted = extractFinishParams(waitMsgs);
    expect(extracted).toEqual({
      status: "done",
      summary: "Paused",
      output: { state: "waiting", summary: "Paused", afterSeconds: 300, result: { step: 1 }, facts: [] },
    });
  });
});
