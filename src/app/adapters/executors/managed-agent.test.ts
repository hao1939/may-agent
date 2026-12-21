import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Type } from "typebox";
import { defineApp } from "@may-agent/sdk/app";
import { createAgentRun, createFinishTool, createReadTool, createWriteTool, type SubagentDefinition } from "@may-agent/sdk/runtime";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskAgentRunner } from "./managed-agent.js";
import { runTaskAgent } from "../../core/tasks/attempt-execution.js";
import type { TaskAgentInput } from "../../core/tasks/execution.js";
import { appTaskExecutionPaths, withAppTaskWorkspace } from "../../core/tasks/app-task-output-paths.js";
import { executePreparedAgent, prepareAgentExecution, type PreparedAgentExecution } from "../../../lib/agent-execution.js";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { usageReply } from "../../../../test/fixtures/execution-usage.js";
import { fakeModel } from "../../../../test/fixtures/model.js";
import type { CallAgentOptions } from "../../../lib/manager.js";
import { SubagentManager } from "../../../lib/manager.js";
import { EventBus } from "../../core/events/bus.js";
import { AppRegistry } from "../../core/apps/registry.js";
import { closeInstalledAppTaskRuntimes, installAppTaskRuntimes } from "../../core/tasks/app-task-runtime.js";
import { closeDb } from "../../../lib/db/connection.js";

test.each([
  { terminal: "finish", status: "done" },
  { terminal: "finish", status: "blocked" },
  { terminal: "reconcile", status: "done" },
])("a valid $terminal/$status report retains useful work and the Task's continuation decision", async ({ terminal, status }: { terminal: string; status: string }) => {
  const root = mkdtempSync(join(tmpdir(), "may-task-report-"));
  try {
    const report = {
      state: "waiting", continue: true, summary: "Patch written; verification remains.",
      facts: ["Patch saved"], result: { changes: ["parser.ts"] },
    };
    const blockedFacts = { payload: "x".repeat(9000) };
    let calls = 0;
    const runner = createTaskAgentRunner({ manager: {
      callAgent: async (_agent: string, task: string, options: CallAgentOptions) => {
        const prepared = prepareAgentExecution({
          ...options, task, projectRoot: root, sessionId: "report-fixture",
          definition: { name: "worker", description: "fixture", domain: "test", tools: [],
            model: { api: "openai-responses", provider: "fixture", id: "model-a" } as SubagentDefinition["model"] },
          createFinish: () => createFinishTool({ projectRoot: root }),
        });
        prepared.runner.streamFn = () => {
          calls++;
          if (calls > 1) throw new Error("Valid Task contribution unexpectedly rejected");
          const stream = createAssistantMessageEventStream();
          stream.push({ type: "done", reason: "toolUse", message: usageReply({
            stopReason: "toolUse", content: [{ type: "toolCall", id: "report", name: terminal,
              arguments: terminal === "reconcile" ? report : {
                status,
                summary: report.summary,
                output: report,
                ...(status === "blocked" ? { facts: blockedFacts } : {}),
              } }],
          }) });
          return stream;
        };
        const result = await executePreparedAgent(prepared);
        return { ...result, sessionId: prepared.sessionId, duration: "0s", outputDir: root };
      },
    } as unknown as SubagentManager });
    const result = await runner.execute({
      descriptor: { id: "sample", app: {} },
      attempt: { read: { tasks: {} },
        task: { id: "work", generation: 1, outcome: "Implement and test", acceptance: [] },
        role: { agent: "worker", instructions: "Implement and test" }, events: { items: [] }, waits: {} },
      executionPaths: { projectDir: root, workspaceDir: root },
      childContext: { live: [], completed: [] }, dependencies: [],
    } as unknown as TaskAgentInput);
    expect(calls).toBe(1);
    expect(result.executionFailed).toBeUndefined();
    if (status === "done") {
      expect(result.handlerResult).toMatchObject(report);
      expect(result.handlerResult.result).not.toHaveProperty("testResults");
    } else {
      expect(result).toMatchObject({
        handlerBlocked: true,
        handlerResult: {
          state: "waiting",
          summary: report.summary,
          result: report,
          facts: [`execution-facts:${JSON.stringify(blockedFacts)}`],
        },
      });
      expect(result.handlerResult.facts[0]).not.toContain("workflow-run:");
    }
    expect(result.handlerResult.actions).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("owner retry stays App-bound and reviewed model renewal uses a separate explicit tool", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-owner-retry-"));
  try {
    const calls: string[] = [];
    const runner = createTaskAgentRunner({ manager: {
      callAgent: async (_agent: string, task: string, options: CallAgentOptions) => {
        const prepared = prepareAgentExecution({
          ...options, task, projectRoot: root, sessionId: "retry-owner",
          definition: { name: "owner", description: "fixture", domain: "test", model: fakeModel(),
            tools: [createWriteTool(root), { ...createWriteTool(root), name: "other" }] },
        });
        const call = prepared.tools.find(tool => tool.name === "call_tool")!;
        const retry = (appId: string) => call.execute("test", { name: "task_retry", arguments: {
          appId, taskId: "target", expectedGeneration: 1, expectedResourceVersion: 4,
        } });
        expect((await retry("foreign")).content).toMatchObject([{ text: expect.stringContaining("error") }]);
        expect(calls).toEqual([]);
        expect((await retry("sample")).content).toMatchObject([{ text: expect.stringContaining("requeued") }]);
        const approval = await call.execute("approve", { name: "approve_model_calls", arguments: {
          appId: "foreign", taskId: "target", expectedGeneration: 1, expectedResourceVersion: 4,
          stoppedAttemptId: "stop", reason: "Checked prior effects",
        } });
        expect(approval.content).toMatchObject([{ text: expect.stringContaining("requeued") }]);
        return { status: "done", sessionId: "retry-owner", structuredResult: {
          state: "converged", summary: "Retry requested", facts: ["receipt obtained"],
        } };
      },
    } as unknown as SubagentManager });
    await runner.execute({
      descriptor: { id: "sample", app: {} },
      attempt: { read: { tasks: {} }, role: { agent: "owner" }, events: { items: [] },
        task: { id: "review", generation: 1, outcome: "Review", acceptance: [] }, waits: {} },
      executionPaths: { projectDir: root, workspaceDir: root, appDir: root },
      childContext: { live: [], completed: [] }, dependencies: [],
      retryTask: ({ taskId }: { taskId: string }) => {
        calls.push(taskId);
        return { disposition: "requeued" };
      },
      approveModelCalls: ({ appId, stoppedAttemptId }: { appId: string; stoppedAttemptId: string }) => {
        calls.push(`${appId}/${stoppedAttemptId}`);
        return { disposition: "requeued" };
      },
    } as unknown as TaskAgentInput);
    expect(calls).toEqual(["target", "foreign/stop"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Task roots resolve and dispatch same-name agents only inside the owning App namespace", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-managed-task-namespace-"));
  try {
    const selected: string[] = [];
    const definitions = new Map<string, SubagentDefinition>([
      ["alpha/worker", {
        name: "worker", description: "Alpha worker", domain: "test", model: fakeModel(), tools: [],
        appLocal: true, projectId: "alpha", systemPrompt: "You are Alpha worker.",
      }],
      ["beta/worker", {
        name: "worker", description: "Beta worker", domain: "test", model: fakeModel(), tools: [],
        appLocal: true, projectId: "beta", systemPrompt: "You are Beta worker.",
      }],
    ]);
    const runner = createTaskAgentRunner({ manager: {
      callAgentDefinition: async (definition: SubagentDefinition, _task: string, options: CallAgentOptions) => {
        selected.push(`${definition.projectId}/${definition.name}`);
        expect(options.taskContext?.agentDefinitions).toBe(definitions);
        return {
          status: "done", sessionId: `s_${definition.projectId}`, messages: [], duration: "0s", outputDir: root,
          finishResult: { status: "done", summary: `${definition.projectId} complete` },
          structuredResult: { state: "converged", summary: `${definition.projectId} complete`, facts: [] },
        };
      },
    } as unknown as SubagentManager }, definitions);

    for (const appId of ["alpha", "beta"] as const) {
      const result = await runTaskAgent({
        opts: { agents: runner },
        descriptor: { id: appId, appDir: root, projectDir: root, app: {} },
        claim: { agent: "worker" },
        attempt: {
          maxAttemptMs: 1_000,
          read: { tasks: {} }, task: { id: "root", generation: 1, outcome: "Run", acceptance: [] },
          role: { agent: "worker", instructions: "unscoped" }, events: { items: [] }, waits: {},
        },
        executionPaths: { appDir: root, projectDir: root, workspaceDir: root },
        childContext: { live: [], completed: [] }, taskSnapshot: { live: [], truncated: false },
        taskEvents: {} as never, acceptedLiveEventIds: () => [], sessionStarted: () => {},
      } as any);
      expect(result.handlerResult).toMatchObject({ state: "converged", summary: `${appId} complete` });
    }
    expect(selected).toEqual(["alpha/worker", "beta/worker"]);
    expect(runner.role("alpha/worker")).toEqual({ agent: "alpha/worker", instructions: "You are Alpha worker." });
    expect(runner.role("beta/worker")).toEqual({ agent: "beta/worker", instructions: "You are Beta worker." });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("App installation prepares and publishes a local Task agent despite a loaded global namesake", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-managed-app-fallback-"));
  const projectsRoot = join(root, "projects");
  const appDir = join(projectsRoot, "alpha.app");
  const agentDir = join(appDir, "agents", "worker-profile");
  const persistDir = join(root, "state");
  const bus = new EventBus();
  let manager: SubagentManager | undefined;
  try {
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(appDir, "tasks"), { recursive: true });
    writeFileSync(join(agentDir, "agent.json"), JSON.stringify({ name: "worker" }));
    writeFileSync(join(appDir, "tasks", "seed.json"), JSON.stringify({
      root_task_id: "root",
      groups: { root: { id: "root", parent_id: null } },
    }));

    manager = new SubagentManager({
      persistDir,
      bus,
      agentRunFactory: (config) => createAgentRun({
        ...config,
        streamFn: (model) => {
          const stream = createAssistantMessageEventStream();
          stream.push({
            type: "done",
            reason: "toolUse",
            message: usageReply({
              api: model.api,
              provider: model.provider,
              model: model.id,
              stopReason: "toolUse",
              content: [{
                type: "toolCall",
                id: "finish-alpha",
                name: "finish",
                arguments: {
                  status: "done",
                  summary: "Alpha Task complete",
                  output: {
                    state: "converged",
                    summary: "Alpha Task complete",
                    facts: ["agent:alpha"],
                    result: { owner: model.id },
                  },
                },
              }],
            }),
          });
          return stream;
        },
      }),
    });
    const common = {
      name: "worker", description: "Worker", domain: "fixture", tools: [], projectRoot: root,
    };
    manager.register({
      ...common, model: { ...fakeModel(), id: "global" }, systemPrompt: "Global instructions",
    });
    const registrations: Array<{ agent: string; appDir: string; agentDir?: string }> = [];
    const runner = createTaskAgentRunner({
      manager,
      registerLocalAgent: async (agent, selectedAppDir, resolvedDir) => {
        registrations.push({ agent, appDir: selectedAppDir, agentDir: resolvedDir });
        if (agent !== "worker" || selectedAppDir !== appDir || resolvedDir !== agentDir) return false;
        manager!.register({
          ...common,
          appLocal: true,
          projectId: "alpha",
          agentDir,
          model: { ...fakeModel(), id: "alpha" },
          systemPrompt: "Alpha instructions",
        });
        return true;
      },
    });
    const app = defineApp({
      id: "alpha",
      agent: "worker",
      version: 1,
      inputSchema: Type.Object({ kind: Type.String(), data: Type.Unknown() }),
      task: () => ({
        kind: "desired",
        intent: {
          id: "work",
          parentId: "root",
          agent: "worker",
          outcome: "Prove local fallback",
          acceptance: ["Alpha executes"],
        },
      }),
      tasks: { maxConcurrent: 1 },
    });
    const registry = new AppRegistry(async () => [{ appDir, definition: app }]);
    await registry.reload();
    await installAppTaskRuntimes({
      projectRoot: root,
      projectsRoot,
      agentsRoot: join(root, "agents"),
      sharedRoot: root,
      persistDir,
      bus,
      appRegistrySnapshot: registry.snapshot(),
      agents: runner,
    }, { deferRecovery: true });

    const published = runner.snapshot();
    expect(registrations).toEqual([{ agent: "worker", appDir, agentDir }]);
    expect(published.available("alpha/worker")).toBe(true);
    expect(published.available("global/worker")).toBe(true);
    expect(published.role("alpha/worker")).toEqual({
      agent: "alpha/worker",
      instructions: "Alpha instructions",
    });
    let dispatched: SubagentDefinition | undefined;
    manager.callAgentDefinition = async (definition, _task, options) => {
      dispatched = definition;
      expect(options?.taskContext?.agentDefinitions.get("alpha/worker")).toBe(definition);
      return {
        status: "done",
        sessionId: "s_alpha",
        messages: [],
        duration: "0s",
        outputDir: root,
        finishResult: { status: "done", summary: "Alpha Task complete" },
        structuredResult: {
          state: "converged",
          summary: "Alpha Task complete",
          facts: ["agent:alpha"],
          result: { owner: definition.model.id },
        },
      };
    };

    const execution = await runTaskAgent({
      opts: { agents: published },
      descriptor: { id: "alpha", appDir, projectDir: root, app: {} },
      claim: { agent: "worker" },
      attempt: {
        maxAttemptMs: 1_000,
        read: { tasks: {} },
        task: { id: "work", generation: 1, outcome: "Run Alpha", acceptance: [] },
        role: published.role("alpha/worker"),
        events: { items: [] },
        waits: {},
      },
      executionPaths: { appDir, projectDir: root, workspaceDir: root },
      childContext: { live: [], completed: [] },
      taskSnapshot: { live: [], truncated: false },
      taskEvents: {} as never,
      acceptedLiveEventIds: () => [],
      sessionStarted: () => {},
    } as any);
    expect(execution.handlerResult).toMatchObject({
      state: "converged",
      summary: "Alpha Task complete",
      result: { owner: "alpha" },
    });
    expect(dispatched).toBe(manager.getAgentDefinition("alpha/worker"));
    expect(dispatched).toMatchObject({
      name: "worker",
      projectId: "alpha",
      agentDir,
      systemPrompt: "Alpha instructions",
    });
  } finally {
    await closeInstalledAppTaskRuntimes(bus);
    if (manager) {
      const sessions = manager.status();
      for (const session of sessions) manager.cancel(session.sessionId);
      await Promise.allSettled(sessions.map((session) => manager!.waitFor(session.sessionId)));
    }
    closeDb(persistDir);
    rmSync(root, { recursive: true, force: true });
  }
});

test("explicit global Task executors require the declared global definition after local fallback registration", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-managed-explicit-global-"));
  try {
    const projectsRoot = join(root, "projects");
    const appDir = join(projectsRoot, "alpha.app");
    const agentDir = join(appDir, "agents", "worker-profile");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "agent.json"), JSON.stringify({ name: "worker" }));

    const available = new Set<string>();
    const registrations: Array<{ agent: string; appDir: string; agentDir?: string }> = [];
    const runner = createTaskAgentRunner({
      manager: {
        hasAgent: (agent: string) => available.has(agent),
      } as unknown as SubagentManager,
      registerLocalAgent: async (agent, selectedAppDir, resolvedDir) => {
        registrations.push({ agent, appDir: selectedAppDir, agentDir: resolvedDir });
        available.add("alpha/worker");
        return true;
      },
    });
    const preparation = { source: { projectsRoot }, appId: "alpha", appDir, agent: "global/worker" } as any;

    await expect(runner.prepare(preparation)).resolves.toBe(false);
    expect(registrations).toEqual([{ agent: "worker", appDir, agentDir }]);
    expect(available.has("alpha/worker")).toBe(true);
    expect(available.has("global/worker")).toBe(false);

    available.add("global/worker");
    await expect(runner.prepare(preparation)).resolves.toBe(true);
    expect(registrations).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Task roots reject a foreign same-name agent when the owning App profile is missing", async () => {
  const foreign: SubagentDefinition = {
    name: "worker", description: "Beta worker", domain: "test", model: fakeModel(), tools: [],
    appLocal: true, projectId: "beta",
  };
  let dispatched = false;
  const runner = createTaskAgentRunner({ manager: {
    callAgentDefinition: async () => { dispatched = true; throw new Error("must not dispatch"); },
  } as unknown as SubagentManager }, new Map([["beta/worker", foreign]]));

  const result = await runTaskAgent({
    opts: { agents: runner },
    descriptor: { id: "alpha", appDir: "/tmp/alpha", projectDir: "/tmp/alpha", app: {} },
    claim: { agent: "worker" },
    attempt: { maxAttemptMs: 1_000 },
  } as any);

  expect(dispatched).toBe(false);
  expect(result).toMatchObject({
    unavailable: true,
    handlerResult: { state: "error", summary: "Task agent alpha/worker is not available" },
  });
});

test.each([false, true])("managed Task passes policy scope through real preparation (checkout=%s)", async (checkout) => {
  const root = mkdtempSync(join(tmpdir(), "may-managed-policy-"));
  try {
    const appDir = join(root, "projects", "sample.app");
    const projectDir = join(root, "projects", "sample");
    mkdirSync(appDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    const paths = appTaskExecutionPaths(appDir, projectDir);
    const executionPaths = checkout ? withAppTaskWorkspace(paths, join(root, "checkout")) : paths;
    const definition: SubagentDefinition = {
      name: "maintainer", description: "fixture", domain: "test", model: { contextWindow: 10000 } as any,
      projectRoot: appDir, tools: [createWriteTool(appDir)],
      fileWritePolicy: { root, protectedPaths: [], grants: [{ paths: ["agents/*/agent.json"], writers: ["maintainer"] }] },
    };
    let preparedCount = 0;
    const runner = createTaskAgentRunner({ manager: {
      callAgentDefinition: async (selected: SubagentDefinition, task: string, options: CallAgentOptions) => {
        const prepared = prepareAgentExecution({ ...options, definition: selected, task,
          projectRoot: root, sessionId: "fixture", createFinish: () => createFinishTool({ projectRoot: root }) });
        const write = prepared.tools.find(tool => tool.name === "write")!;
        const result = await write.execute("probe", { path: "agents/worker/agent.json", content: "{}" });
        expect(result.content).toMatchObject([{ type: "text", text: expect.stringContaining("WRITE BLOCKED") }]);
        preparedCount++;
        return { status: "done", sessionId: "fixture", structuredResult: { state: "converged", summary: "Scope checked", facts: [] } };
      },
    } as unknown as SubagentManager }, new Map([[`sample/${definition.name}`, definition]]));
    const input = {
      descriptor: { id: "sample", app: {} },
      attempt: { read: { tasks: {} },
        task: { id: "work", generation: 1, outcome: "Inspect policy", acceptance: [] },
        role: { agent: definition.name, instructions: "Inspect policy" }, events: { items: [] }, waits: {} },
      executionPaths, childContext: { live: [], completed: [] }, dependencies: [],
    } as unknown as TaskAgentInput;
    expect((await runner.execute(input)).handlerResult.state).toBe("converged");
    expect(preparedCount).toBe(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.each(["event", "continued-input"])("generic agent execution carries %s facts without reading private deployment files", async (source) => {
  const root = mkdtempSync(join(tmpdir(), "may-generic-agent-evidence-"));
  try {
    const receipts = join(root, ".state", "deploy-receipts");
    mkdirSync(receipts, { recursive: true });
    // Previously this file selected a deployment prompt for an unrelated App.
    writeFileSync(
      join(receipts, "private.json"),
      JSON.stringify({
        version: 1,
        project: "maintenance",
        taskId: "work",
        correlation: "private-correlation",
        artifactSha: "private-artifact",
        phase: "requested",
        requestedAt: new Date().toISOString(),
      }),
    );
    let prompt = "";
    const runner = createTaskAgentRunner({
      manager: {
        callAgent: async (_agent: string, text: string, options: CallAgentOptions) => {
          const prepared = prepareAgentExecution({
            ...options,
            task: text,
            projectRoot: root,
            sessionId: "model-facing-finish",
            definition: { name: "worker", description: "fixture", domain: "test", tools: [],
              model: { api: "openai-responses", provider: "fixture", id: "model-a" } as SubagentDefinition["model"] },
          });
          const finish = prepared.tools.find((tool) => tool.name === "finish")!;
          const reconcile = prepared.tools.find((tool) => tool.name === "reconcile")!;
          const parameters = finish.parameters as any;
          expect(parameters.type).toBe("object");
          // Compact Host-managed intent schema: finish + reconcile combined stays under 2 KB (down from ~24.7 KB).
          expect(JSON.stringify(finish.parameters).length + JSON.stringify(reconcile.parameters).length).toBeLessThan(2000);
          // Simple intent call without nested `output` is translated by Host into canonical `converged`.
          const simpleDone = await finish.execute("simple-done", { status: "done", summary: "Verified cleanly" }, undefined, undefined);
          expect((simpleDone as any).terminate).toBe(true);
          // Invalid explicit `output` (non-object) is still rejected at runtime.
          const invalidExplicitOutput = await finish.execute("bad-output", { status: "done", summary: "Bad", output: "not-an-object" }, undefined, undefined);
          expect(invalidExplicitOutput.content).toEqual([{ type: "text", text: expect.stringContaining("expected an object") }]);
          // Simple wait intent translates waitUntil -> reviewAt.
          const simpleWait = await finish.execute("simple-wait", { status: "wait", summary: "Waiting", waitUntil: "2026-12-16T00:00:00Z" }, undefined, undefined);
          expect((simpleWait as any).terminate).toBe(true);
          const invalidReport = {
            state: "waiting", summary: "Pending", facts: [], conditions: [{
              id: "sample", type: "sample.state", subject: "sample:1", owner: "app:example", expected: {},
            }],
          };
          const validReport = {
            state: "waiting", summary: "Pending", facts: [], conditions: [{
              id: "sample", type: "sample.state", subject: "sample:1", owner: "app:example", expected: { state: "ready" },
            }],
          };
          const conflict = { ...validReport, state: "converged", inputKeys: ["task:update"] };
          for (const [tool, args] of [
            [finish, { status: "done", summary: "Pending", conditions: validReport.conditions }],
            [finish, { status: "done", summary: "Pending", output: conflict }],
            [reconcile, conflict],
          ] as const) {
            const rejected = await tool.execute("conflict", args, undefined, undefined);
            expect(rejected.terminate).not.toBe(true);
            expect(rejected.content).toEqual([{
              type: "text",
              text: expect.stringMatching(/Conditions are valid only for waiting.*inputKeys.*resume.*fulfilled/),
            }]);
          }
          for (const name of ["finish", "reconcile"]) {
            const terminal = prepared.tools.find(tool => tool.name === name)!;
            expect(terminal).toBeDefined();
            const report = (output: unknown) => name === "reconcile" ? output : { status: "done", summary: "Pending", output };
            const invalid = await terminal.execute(`invalid-${name}`, report(invalidReport));
            expect(invalid.content).toEqual([{ type: "text", text: expect.stringContaining("expected.state must be ready") }]);
            const valid = await terminal.execute(`valid-${name}`, report(validReport));
            expect(valid.terminate).toBe(true);
          }
          const agent = createAgentRun({
            ...prepared.runner,
            streamFn: (_model, context) => {
              prompt = JSON.stringify(context.messages);
              const stream = createAssistantMessageEventStream();
              stream.push({ type: "done", reason: "stop", message: usageReply() });
              return stream;
            },
          });
          await agent.prompt(prepared.prompt);
          return {
            status: "done",
            sessionId: "fixture",
            structuredResult: {
              state: "converged",
              summary: "Observed operation",
              facts: ["event:1"],
            },
          };
        },
      } as unknown as SubagentManager,
    });
    const input = {
      descriptor: { id: "example", app: { tasks: {
        validateCondition: (condition: { expected: { state?: string } }) =>
          condition.expected.state === "ready" ? null : "expected.state must be ready",
      } } },
      attempt: {
        read: { tasks: {} },
        task: { id: "work", generation: 1, outcome: "Inspect evidence", acceptance: [] },
        role: { agent: "worker", instructions: "Inspect ordinary facts" },
        events: {
          items: [
            {
              eventId: 1,
              event: {
                type: "deployment.settled",
                data: {
                  reason: "restart-aware-deploy-receipt",
                  deploymentReceipt: { correlation: "event-correlation", phase: "succeeded" },
                },
              },
            },
          ],
        },
        waits: {},
      },
      executionPaths: { projectDir: root, workspaceDir: root },
      childContext: { live: [], completed: [] },
      dependencies: [],
    } as unknown as TaskAgentInput;
    if (source === "continued-input") {
      input.attempt.events = {
        items: [], truncated: false,
        continuedInputs: [{ observedAt: new Date().toISOString(), event: {
          type: "app.task.requested", data: { idempotencyKey: "original-review", input: { kind: "message", data: { text: "Review the original artifact" } } },
        } }],
      };
    }
    const result = await runner.execute(input);
    expect(result.handlerResult).toMatchObject({
      state: "converged",
      summary: "Observed operation",
      facts: ["event:1"],
    });
    expect(prompt).toContain(source === "event" ? "event-correlation" : "Review the original artifact");
    expect(prompt).not.toContain("private-correlation");
    expect(prompt).not.toContain("Restart-aware deploy receipt");
    expect(prompt).not.toContain("Do not deploy again");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("flags modelRateLimited only for LLM AssistantMessage.errorMessage rate-limit errors, never non-model HTTP 429s", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-task-429-"));
  try {
    let errorMessage: string | undefined;
    let error = "GitHub REST API returned HTTP 429 Too Many Requests";
    const runner = createTaskAgentRunner({
      manager: {
        callAgent: async () => ({ sessionId: "s-429", status: "error" as const, lastAssistantText: null, messages: [], duration: "0s", outputDir: root, error, errorMessage }),
      } as unknown as SubagentManager,
    });
    const input = {
      descriptor: { id: "sample", app: {} },
      attempt: { read: { tasks: {} }, task: { id: "work", generation: 1, outcome: "Check", acceptance: [] }, role: { agent: "worker", instructions: "Check" }, events: { items: [] }, waits: {} },
      executionPaths: { projectDir: root, workspaceDir: root },
      childContext: { live: [], completed: [] },
      dependencies: [],
    } as unknown as TaskAgentInput;
    expect((await runner.execute(input)).modelRateLimited).toBeUndefined();
    for (const msg of [
      "429 insufficient_quota: check billing",
      '429: {"message":"Quota exceeded; out of budget"}',
      "429 GoUsageLimitError",
      '403: {"message":"Rate limit exceeded","code":"rateLimitExceeded"}',
      "API error (401): unauthorized; rate limit header 0",
    ]) {
      errorMessage = error = msg;
      expect((await runner.execute(input)).modelRateLimited).toBeUndefined();
    }
    for (const msg of ["github-copilot API error (429)", "rate_limit_error", "rate_limit_exceeded", "Rate limit reached"]) {
      errorMessage = error = msg;
      expect((await runner.execute(input)).modelRateLimited).toBe(true);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

async function verifyClaimReader(prepared: PreparedAgentExecution, events: object, controller: AbortController) {
  const reader = prepared.tools.find(tool => tool.name === "read_assigned_input");
  if (!reader) throw Error("Assigned input reader not available");
  const pages: string[] = [];
  for (let page = 1; page <= 100; page++) {
    const result = await reader.execute(`page-${page}`, { page });
    const block = result.content[0];
    if (block.type !== "text") throw Error("Expected assigned input text");
    expect(Buffer.byteLength(block.text)).toBeLessThanOrEqual(8192);
    pages.push(block.text);
    if (page === result.details.pages) break;
  }
  expect(JSON.parse(pages.join(""))).toEqual(events);
  await expect(reader.execute("overflow", { page: pages.length + 1 })).rejects.toThrow();
  controller.abort();
  await expect(reader.execute("cancelled", { page: 1 })).rejects.toThrow();
}

test.each(["default", "passthrough", "custom", "no-reader", "large-backlog", "detail-failure", "large-detail-failure"])(
  "managed %s keeps one decision view and recoverable assigned input on each model call",
  async mode => {
    const root = mkdtempSync(join(tmpdir(), "managed-brief-"));
    try {
      const task = {
        id: "review", generation: 1, resourceVersion: 7, agent: "worker", status: "running",
        outcome: "Review the candidate", acceptance: ["Check exact revision"], input: { target: "candidate-42" },
      };
      const large = mode.startsWith("large-");
      const body = (large ? "x🧪".repeat(25_000) : "x".repeat(4500)) + "required-tail";
      const noReader = mode === "no-reader" || mode === "large-backlog";
      const controller = new AbortController();
      const events = {
        inputs: [{ id: "one", key: "task:one" }], truncated: false,
        items: [
          { eventId: 1, event: { type: "app.task.requested", data: { request: { id: "one", input: { kind: "message", data: { body } } } } } },
          { eventId: 3, event: { type: "review.observed", data: { verdict: "hold" } } },
        ],
        continuedInputs: [{ eventId: 2, event: { type: "app.task.requested", data: { message: "Still owed" } } }],
      };
      const calls: string[] = [];
      const worker: SubagentDefinition = {
        name: "worker", description: "fixture", domain: "test", model: fakeModel(),
        tools: noReader ? [] : [createReadTool(root)],
        ...(mode === "custom" || mode === "passthrough" ? {
          contextPreparation: ({ task }) => mode === "custom" ? "Use the review checklist" : task,
        } : {}),
      };
      const runner = createTaskAgentRunner({ manager: {
        callAgentDefinition: async (definition: SubagentDefinition, text: string, options: CallAgentOptions) => {
          if (!options.taskContext) throw Error("Missing Task context");
          // Rendering must survive a different telemetry label.
          options.source = "fixture";
          const detailRoot = join(root, "details");
          if (mode.endsWith("detail-failure")) writeFileSync(detailRoot, "not a directory");
          options.taskContext.detailRoot = detailRoot;
          const prepared = prepareAgentExecution({ ...options, task: text, projectRoot: root, sessionId: "brief", definition });
          expect(JSON.parse(prepared.task)).toMatchObject({
            outcome: task.outcome, acceptance: task.acceptance, input: task.input, inputKeys: ["task:one"],
          });
          expect(prepared.task).not.toContain("prior-decision");
          if (mode === "custom") expect(prepared.prompt).toBe("Use the review checklist");
          const agent = createAgentRun({
            ...prepared.runner,
            streamFn: (_model, context) => {
              const request = JSON.stringify(context.messages);
              for (const marker of [task.outcome, task.acceptance[0], "candidate-42", "prior-decision", "wait-for-review", "other-app"]) {
                expect(request.split(marker)).toHaveLength(2);
              }
              const content = context.messages.at(-1)?.content;
              const block = Array.isArray(content) && content.find(item => item.type === "text");
              if (!block || block.type !== "text") throw Error("Missing model-facing brief");
              calls.push(block.text);
              const stream = createAssistantMessageEventStream();
              stream.push({ type: "done", reason: "stop", message: usageReply() });
              return stream;
            },
          });
          await agent.prompt(prepared.prompt);
          await agent.prompt("Refresh");
          if (large) {
            expect(calls[0]).toContain("read_assigned_input");
            await verifyClaimReader(prepared, events, controller);
          } else {
            expect(prepared.tools.some(tool => tool.name === "read_assigned_input")).toBe(false);
          }
          return { status: "done", sessionId: "brief", structuredResult: { state: "converged", summary: "ok", facts: [] } };
        },
      } as unknown as SubagentManager }, new Map([[worker.name, worker]]));
      await runner.execute({
        descriptor: { id: "sample", app: {} },
        attempt: {
          task, signal: controller.signal, attemptId: "att-1", resourceVersion: 7, role: { agent: "worker", instructions: "Review" },
          read: { tasks: { get: async () => {
            if (calls.length) throw Error("read unavailable");
            return { ...task, resourceVersion: 8, summary: "latest observation",
              pendingEvents: { items: [{ eventId: 4, event: { type: "pending", data: { message: "Not claimed" } } }] } };
          } } },
          events,
          children: { live: [], completed: [] }, waits: { open: [], note: "wait-for-review" },
          previousAttempt: { generation: 1, attemptId: "old", state: "completed",
            acceptedResult: { state: "waiting", summary: "prior-decision", facts: [] } },
        },
        executionPaths: { appDir: root, projectDir: root, workspaceDir: root },
        dependencies: [{ id: "other-app", description: "Review service" }],
      } as unknown as TaskAgentInput);
      expect(calls).toHaveLength(2);
      if (noReader) expect(calls[0]).toContain("No file reader");
      if (large) expect(Buffer.byteLength(calls[0])).toBeLessThan(16_384);
      const [first, later] = calls.map(text => JSON.parse(text.slice(text.indexOf("\n{"))));
      expect(first.observed.refresh.available).toBe(true);
      expect(first.observed.readAt).toBeString();
      expect(later.observed).toMatchObject({
        refresh: { available: false }, snapshot: "last-successful-read", readAt: first.observed.readAt, resourceVersion: 8,
      });
      expect(later.current.summary).toBe("latest observation");
      for (const packet of [first, later]) {
        if (mode === "no-reader" || mode === "detail-failure") {
          expect(packet.events.attemptInput.items[0].event.data.request.input.data.body).toBe(body);
        } else {
          expect(packet.events.attemptInput.omitted).toBe(true);
          expect(JSON.stringify(packet)).not.toContain("required-tail");
          if (mode === "large-detail-failure") expect(packet.coverage.detailError).toBeTruthy();
          else if (!noReader) {
            const detail = JSON.parse(readFileSync(packet.coverage.detail, "utf8"));
            expect(detail.events.attemptInput.items[0].event.data.request.input.data.body).toBe(body);
          }
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("Host intent translation maps continue/wait/done, forwards actions/report and caps auto inputKeys at 64", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-task-trim-"));
  try {
    const runner = createTaskAgentRunner({
      manager: {
        callAgent: async (_agent: string, text: string, options: CallAgentOptions) => {
          const prepared = prepareAgentExecution({
            ...options,
            task: text,
            projectRoot: root,
            sessionId: "trim-test",
            definition: {
              name: "worker",
              description: "fixture",
              domain: "test",
              tools: [createReadTool(root)],
              model: { api: "openai-responses", provider: "fixture", id: "model-a" } as SubagentDefinition["model"],
            },
          });
          const finish = prepared.tools.find((tool) => tool.name === "finish")!;
          const cont = await finish.execute("c1", { status: "continue", summary: "More steps left" }, undefined, undefined);
          expect((cont as any).terminate).toBe(true);
          expect((cont.details as any)?.canonicalOutput).toMatchObject({ state: "waiting", continue: true });
          const waitSec = await finish.execute("w1", { status: "wait", summary: "Recheck soon", afterSeconds: 120, report: true, facts: ["step 1"] }, undefined, undefined);
          expect((waitSec as any).terminate).toBe(true);
          expect((waitSec.details as any)?.canonicalOutput).toMatchObject({ state: "waiting", afterSeconds: 120, report: true });
          // Verify blocked checkpoint still accepts structured object facts.
          const blocked = await finish.execute("b1", { status: "blocked", summary: "Need token", facts: { missing: "token" } }, undefined, undefined);
          expect((blocked as any).terminate).toBe(true);
          const done = await finish.execute("d1", { status: "done", summary: "All done", response: "Hi!", result: { ok: true } }, undefined, undefined);
          expect((done as any).terminate).toBe(true);
          return {
            status: "done",
            sessionId: "trim-test",
            lastAssistantText: "All done",
            structuredResult: { status: "done", state: "converged", summary: "All done" },
            messages: [],
            duration: "0s",
            outputDir: root,
          };
        },
      } as unknown as SubagentManager,
    });
    const input = {
      descriptor: { id: "sample", app: {} },
      attempt: {
        attemptId: "att-unique-1",
        resourceVersion: 7,
        read: { tasks: {} },
        task: { id: "trim-task", generation: 1, outcome: "Check trim", acceptance: [] },
        role: { agent: "worker", instructions: "Check" },
        events: {
          items: [],
          inputs: [{ inputKey: "msg-42", inputId: "in-42" }],
          truncated: false,
        },
        waits: {},
      },
      executionPaths: { appDir: root, projectDir: root, workspaceDir: root },
      childContext: { live: [], completed: [] },
      dependencies: [{ id: "alex", description: "Owns engineering work" }],
    } as unknown as TaskAgentInput;
    const result = await runner.execute(input);
    expect(result.handlerResult).toMatchObject({ state: "converged", summary: "All done", response: "Hi!", result: { ok: true } });
    // Omitting inputKeys in compact finish preserves omission so Host resultInputKeys() includes live-acknowledged inputs.
    expect(result.handlerResult.inputKeys).toBeUndefined();

    // >64 inputs omit auto-generated inputKeys so canonical 64-item cap is never violated.
    const manyInputs = Array.from({ length: 70 }, (_, i) => ({ inputKey: `k-${i}`, inputId: `i-${i}` }));
    const bigInputRunner = createTaskAgentRunner({
      manager: {
        callAgent: async (_agent: string, text: string, options: CallAgentOptions) => {
          const prepared = prepareAgentExecution({
            ...options, task: text, projectRoot: root, sessionId: "many-in",
            definition: { name: "worker", description: "f", domain: "t", tools: [], model: { api: "openai-responses", provider: "f", id: "m" } as any },
          });
          const finish = prepared.tools.find((t) => t.name === "finish")!;
          const res = await finish.execute("m1", { status: "done", summary: "Handled all" }, undefined, undefined);
          expect((res as any).terminate).toBe(true);
          expect((res.details as any)?.canonicalOutput?.inputKeys).toBeUndefined();
          return { status: "done", sessionId: "many-in", lastAssistantText: "Handled all", messages: [], duration: "0s", outputDir: root };
        },
      } as unknown as SubagentManager,
    });
    const bigRes = await bigInputRunner.execute({
      ...input,
      attempt: { ...input.attempt, events: { items: [], inputs: manyInputs, truncated: false } },
    } as unknown as TaskAgentInput);
    expect(bigRes.handlerResult.state).toBe("converged");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
