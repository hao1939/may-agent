import { normalizeTaskHandlerResult } from "./result.js";
import { describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  Type,
  defineApp,
  taskAgentResultSchema,
  type AppDefinition,
  type AppInputContext,
  type TaskExecutor,
} from "@may-agent/sdk/app";
import { addLogSubscriber } from "@may-agent/sdk/runtime";
import { CodexGoalProgressPublisher } from "../../adapters/executors/codex/codex-goal-progress.js";
import { readTaskChecks } from "./task-check-observations.js";
import { UNEXPECTED_UNHANDLED_SIGNAL_SOURCE_QUERY } from "../../metric-source-measurement.js";
import { HOST_HARNESS_METRICS, buildAppEvolutionMetrics } from "../../adapters/reporting/evolution-metrics.js";
import { DbWriter } from "../../../lib/db-writer.js";
import { openDatabase } from "../../../lib/db.js";
import { EVENT_DELIVERY_RESULT, EVENT_ROW_ID, type AgentEvent } from "../events/bus.js";
import { loadPersistedEvent } from "../events/persisted.js";
import { createEventInterface } from "../events/interface.js";
import { startAppInboxRuntime } from "../../composition/app-inbox-runtime.js";
import { appInputFeedbackEvent } from "../inbox/input-result.js";
import { AppInboxHost } from "../inbox/app-inbox-host.js";
import { admitTaskInput } from "../state/inbox.js";
import { createAppInboxItem, listAppInboxItems } from "../state/app-inbox-store.js";
import {
  claimAppInboxItem,
  completeAppInboxClaim,
  waitAppInboxClaim,
} from "../../../../test/fixtures/legacy-inbox.js";
import { AppRegistry } from "../apps/registry.js";
import { discoverAppDefinitions } from "../../adapters/discovery/app-definitions.js";
import { createAppTaskCapability } from "./app-task-capability.js";
import { createAppTaskEvents } from "./app-task-emitter.js";
import { projectAppTaskReconciliationEvents, readAppTaskWaitPromptContext } from "./app-task-context.js";
import { trackAppTaskConditionEventForTasks } from "./app-task-condition-tracker.js";
import {
  admitLoadedCanonicalAppTaskEvent,
  admitStandaloneCanonicalAppTaskEvent,
  attachLoadedAppTask,
  cancelLoadedAppTask,
  closeInstalledAppTaskRuntimes,
  installAppTaskRuntimes as installCoreTaskRuntimes,
  previewLoadedCanonicalAppTaskEvent,
  previewLoadedCanonicalAppTaskEventRoutes,
  readLoadedAppTaskView,
  readLoadedAppTaskInputResult,
  reconcileLoadedAppTaskOnce,
  recoverInstalledAppTasks,
  reopenLoadedAppTask,
} from "./app-task-runtime.js";
import { createTaskAttemptProcessExecutor } from "../../composition/workers/task-attempt-process.js";
import { recoverTaskConditions } from "./dependency-admission.js";
import { createGitTaskWorkspaces, gitTaskWorkspaces } from "../../adapters/workspaces/git.js";
import { readTaskWorkload } from "../reads/task-workload.js";
import { createTaskAgentRunner } from "../../adapters/executors/managed-agent.js";
import { createTaskSessionRecovery } from "../../adapters/executors/session-recovery.js";
import { createTaskWorkflowRunner } from "../../adapters/executors/workflow.js";
import type { TaskAgentRunner, TaskSessionRecovery } from "./execution.js";
import {
  applyCanonicalAgentResidueCleanup,
  beginCanonicalAgentResidueGuard,
  planCanonicalAgentResidueCleanup,
  rejectConvergedDirectAgentResidue,
} from "../../adapters/executors/agent-workspace.js";
import {
  associateAppTaskSession,
  claimObservedAppTask,
  recoverableAppTaskAttempts,
  completeAppTask,
  deferAppTask,
  failAppTaskAttempt,
  retryFailedAppTask,
  observeAppTaskIntent,
  readAppTaskAdmissionOutcome,
  readAppTaskIntent,
  recordAppTaskTrigger,
  recordAppTaskAttemptSession,
  releaseStaleAppTaskResult,
  stopAppTaskAttempt,
  appTaskContext,
} from "./app-task-reconciler.js";
import { readTaskSnapshot, type AppTaskContext } from "./app-task-store.js";
import { HostCapacity } from "../scheduling/host-capacity.js";
import { closeDb, getDb } from "../../../lib/db/connection.js";
import { AppTaskResourceStore } from "../state/app-task-resource-store.js";
import { AppTaskRecoveryScheduler } from "./app-task-recovery.js";
import { makeTaskRetryDue } from "./app-task-test-support.js";
import { projectRuntimePaths } from "./app-task-runtime-state.js";
import { HumanTaskService } from "../../human-task-service.js";
import {
  addSessionBashProcessGroup,
  readSessionBashProcessGroups,
  readSessionMeta,
  writeSessionMeta,
} from "../../../lib/persistence.js";
import { appTaskRuntimeTestSuite } from "../../../../test/fixtures/app-task-runtime.js";

const {
  roots,
  installAppTaskRuntimes,
  admitTaskAppDependencies,
  appTaskTestContext,
  eventBus,
  fixture,
  definition,
  options,
  loadedTaskConfig,
  readAcceptedRuntimeAttempt,
  advanceRuntimeTaskRetry,
  mutateRuntimeAttemptFixture,
} = appTaskRuntimeTestSuite();

it.each(["none", "accept", "fail"] as const)("records attempt facts independently of their consumer: %s", async (consumer) => {
  const f = fixture();
  const bus = eventBus();
  const persistDir = join(f.root, "state");
  const writer = new DbWriter(persistDir, { housekeepingIntervalMs: 0 });
  bus.setPersistenceSubscriber(writer.handler);
  bus.setDeliveryRecorder(writer.recordDelivery);
  const types = new Set(["project.task.reconcile.started", "project.task.reconciled"]);
  const observed: string[] = [];
  bus.subscribe((event) => { if (types.has(event.type)) observed.push(event.type); });
  bus.subscribeDurableRoute((event) => {
    if (!types.has(event.type) || consumer === "none") return;
    if (consumer === "fail") throw new Error("Consumer admission unavailable");
    return { accepted: true, by: "fixture:consumer", route: "direct" };
  });
  await installCoreTaskRuntimes({
    ...options(f, bus), installControllers: false,
    executors: {
      fixture: async () => ({ state: "converged", summary: "Work completed", facts: ["fixture:verified"] }),
    },
    appRegistrySnapshot: {
      id: "attempt-observations", generation: 1,
      entries: [{ appDir: f.appDir, definition: definition() }],
    },
  });
  const config = loadedTaskConfig(f);
  const taskId = "work/observation";
  observeAppTaskIntent(config, {
    appAgent: "sample-owner",
    intent: { id: taskId, parentId: "operations", outcome: "Verify", acceptance: ["Value verified"], agent: "sample-owner", executor: "fixture" },
  });
  await reconcileLoadedAppTaskOnce({
    bus, appId: "sample", taskId,
    dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
  });
  expect(observed).toEqual([...types]);
  expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult?.summary).toBe("Work completed");
  const db = getDb(persistDir);
  const receipts = () => db.prepare(`SELECT event_type, delivery_status, accepted_by FROM events
    WHERE event_type IN ('project.task.reconcile.started', 'project.task.reconciled') ORDER BY id`).all();
  expect(receipts()).toEqual(["project.task.reconciled"].map((event_type) => ({
    event_type,
    delivery_status: consumer === "fail" ? "pending" : "accepted",
    accepted_by: consumer === "fail" ? null : consumer === "accept" ? "fixture:consumer" : "event-interface:record",
  })));
  writer.runHousekeeping(Date.now() + 120_001);
  expect(receipts().map((row) => row.delivery_status)).toEqual(consumer === "fail" ? ["unhandled"] : ["accepted"]);
  expect(db.prepare(UNEXPECTED_UNHANDLED_SIGNAL_SOURCE_QUERY).get()).toEqual({ value: consumer === "fail" ? 1 : 0 });
});

it("counts Codex progress published through a real Task attempt as live success without a journal ID", async () => {
  const f = fixture();
  const bus = eventBus();
  const persistDir = join(f.root, "state");
  const writer = new DbWriter(persistDir);
  bus.setPersistenceSubscriber(writer.handler);
  bus.setDeliveryRecorder(writer.recordDelivery);
  const observed: AgentEvent[] = [];
  const seen = Promise.withResolvers<void>();
  const stop = bus.listen((event) => { observed.push(event); seen.resolve(); }, { types: ["project.task.executor.progress"] });
  const registry = {
    id: "codex-progress", generation: 1,
    entries: [{ appDir: f.appDir, definition: definition() }],
  };
  try {
    await installCoreTaskRuntimes({
      ...options(f, bus), installControllers: false,
      executors: {
        fixture: async (attempt) => {
          const publisher = new CodexGoalProgressPublisher({
            async publish(key, event) {
              const receipt = await attempt.publish(key, event);
              expect(receipt.eventId).toBeUndefined();
              return receipt;
            },
          });
          publisher.observe({
            method: "item/completed",
            params: { threadId: "thread-1", turnId: "turn-1", item: {
              id: "progress-1", type: "agentMessage", phase: "commentary", text: "Inspecting fixture facts",
            } },
          });
          expect(await publisher.flush()).toEqual({ queued: 1, published: 1, failed: 0, dropped: 0 });
          expect(new HumanTaskService(getDb(persistDir), { snapshot: () => registry })
            .getTask({ appId: "sample", taskId: "work/progress" })?.progress).toMatchObject({
              stage: "intermediate",
              message: "Inspecting fixture facts",
            });
          expect(getDb(persistDir)
            .prepare("SELECT count(*) AS n FROM events WHERE event_type = 'project.task.executor.progress'").get())
            .toEqual({ n: 0 });
          return { state: "converged", summary: "Work completed", facts: [] };
        },
      },
      appRegistrySnapshot: registry,
    });
    const config = loadedTaskConfig(f);
    const taskId = "work/progress";
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: { id: taskId, parentId: "operations", outcome: "Verify", acceptance: ["Verified"], executor: "fixture" },
    });
    await reconcileLoadedAppTaskOnce({
      bus, appId: "sample", taskId,
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
    });
    await seen.promise;
    expect(observed).toHaveLength(1);
    expect(observed[0][EVENT_ROW_ID]).toBeUndefined();
    expect(observed[0].data).toMatchObject({
      message: "Inspecting fixture facts", emission: { appId: "sample", taskId },
    });
    expect(getDb(persistDir).prepare("SELECT count(*) AS n FROM events WHERE event_type = 'project.task.executor.progress'").get())
      .toEqual({ n: 0 });
    expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult?.summary).toBe("Work completed");
  } finally {
    stop();
  }
});

it("publishes one reopening fact despite a lost publication and operator replay across restart", async () => {
  const f = fixture();
  const persistDir = join(f.root, "state");
  let bus = eventBus();
  let notifications = 0;
  const install = async () => {
    const writer = new DbWriter(persistDir);
    bus.setPersistenceSubscriber(writer.handler);
    bus.setDeliveryRecorder(writer.recordDelivery);
    bus.subscribeDurableRoute((event) => {
      if (event.type !== "app.task.reopened") return;
      notifications++;
      return { accepted: true, by: "fixture:reopening", route: "direct" };
    });
    await installCoreTaskRuntimes({
      ...options(f, bus),
      installControllers: false,
      appRegistrySnapshot: {
        id: "reopen-replay", generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
  };
  await install();
  const config = loadedTaskConfig(f);
  const taskId = "work/reopen";
  observeAppTaskIntent(config, {
    appAgent: "sample-owner",
    intent: { id: taskId, parentId: "operations", outcome: "Measure", acceptance: ["Value recorded"] },
  });
  const task = config.resourceStore.readTask(taskId)!;
  const { cancellation } = cancelLoadedAppTask({
    bus, appId: "sample", taskId, expectedGeneration: task.metadata.generation,
    expectedResourceVersion: task.metadata.resourceVersion, reason: "Owner stopped work",
  });
  const control = {
    appId: "sample", taskId, expectedGeneration: cancellation.generation,
    expectedResourceVersion: cancellation.resourceVersion,
    reason: "User explicitly requested continuation", controlKey: "reopen-measurement",
  };
  const failedPublication = spyOn(bus, "emit").mockImplementationOnce(() => { throw new Error("Publication unavailable"); });
  expect(() => reopenLoadedAppTask({ ...control, bus })).toThrow("Publication unavailable");
  failedPublication.mockRestore();
  expect(config.resourceStore.isCancelled(taskId)).toBe(false);
  const receipt = reopenLoadedAppTask({ ...control, bus });
  expect(notifications).toBe(1);
  expect(reopenLoadedAppTask({ ...control, bus })).toEqual(receipt);
  expect(notifications).toBe(1);
  const current = config.resourceStore.readTask(taskId);
  await closeInstalledAppTaskRuntimes(bus);
  closeDb(persistDir);
  bus = eventBus();
  await install();
  expect(reopenLoadedAppTask({ ...control, bus })).toEqual(receipt);
  expect(notifications).toBe(1);
  expect(loadedTaskConfig(f).resourceStore.readTask(taskId)).toEqual(current);
  expect(getDb(persistDir).prepare("SELECT COUNT(*) AS count FROM events WHERE event_type = 'app.task.reopened'").get()!.count).toBe(1);
});

it("reopens with mapped requirements and one durable input, rolling back failed admission and replaying after restart", async () => {
  const f = fixture();
  const persistDir = join(f.root, "state");
  let bus = eventBus();
  let mappings = 0;
  const app = defineApp({
    ...definition(),
    inputSchema: Type.Object({ kind: Type.Literal("continue"), data: Type.Object({ outcome: Type.String() }) }),
    task(ctx) {
      mappings++;
      const { outcome } = ctx.input.data as { outcome: string };
      return {
        kind: "desired",
        intent: {
          id: "mapper-selected-id",
          parentId: "mapper-selected-parent",
          outcome,
          acceptance: ["Linux and existing platforms pass"],
          executor: "verify",
        },
      };
    },
  });
  const install = async () => {
    const writer = new DbWriter(persistDir);
    bus.setPersistenceSubscriber(writer.handler);
    bus.setDeliveryRecorder(writer.recordDelivery);
    await installCoreTaskRuntimes({
      ...options(f, bus),
      installControllers: false,
      appRegistrySnapshot: { id: "continuation", generation: 1, entries: [{ appDir: f.appDir, definition: app }] },
      executors: {
        verify: async (attempt) => {
          expect(attempt.task.outcome).toBe("Support Linux too");
          return { state: "converged", summary: "All platforms pass", facts: ["test:platforms"] };
        },
      },
    });
  };
  await install();
  let config = loadedTaskConfig(f);
  const taskId = "work/platforms";
  admitTaskInput(config, {
    appId: "sample",
    idempotencyKey: "original",
    inputContext: { id: "original", source: { kind: "human", id: "operator" }, input: { kind: "continue", data: {} } },
    attachment: {
      kind: "desired",
      intent: { id: taskId, parentId: "operations", outcome: "Support existing platforms", acceptance: ["Tests pass"] },
    },
  });
  const original = claimObservedAppTask(config, { taskId, appAgent: "sample-owner", handler: "agent:sample-owner" });
  if (original.kind !== "claimed") throw new Error(original.kind);
  completeAppTask(config, original, { summary: "Existing platforms pass" });
  const before = config.resourceStore.readTask(taskId)!;
  const { cancellation } = cancelLoadedAppTask({
    bus,
    appId: "sample",
    taskId,
    expectedGeneration: before.metadata.generation,
    expectedResourceVersion: before.metadata.resourceVersion,
    reason: "Owner ended work",
  });
  const closed = config.resourceStore.readTask(taskId);
  const control = {
    appId: "sample",
    taskId,
    expectedGeneration: cancellation.generation,
    expectedResourceVersion: cancellation.resourceVersion,
    reason: "User requested Linux support",
    controlKey: "continue-platforms",
    input: { kind: "continue", data: { outcome: "Support Linux too" } },
  };
  expect(() => reopenLoadedAppTask({ ...control, bus, input: { kind: "invalid", data: {} } })).toThrow();
  expect(mappings).toBe(0);
  expect(() => reopenLoadedAppTask({ ...control, bus, input: { kind: "continue", data: { outcome: "" } } })).toThrow(
    "requires an outcome",
  );
  expect(config.resourceStore.readTask(taskId)).toEqual(closed);
  const db = getDb(persistDir);
  db.exec(
    "CREATE TEMP TRIGGER fail_continuation BEFORE INSERT ON app_task_admissions BEGIN SELECT RAISE(ABORT, 'Admission unavailable'); END",
  );
  expect(() => reopenLoadedAppTask({ ...control, bus })).toThrow("Admission unavailable");
  expect(config.resourceStore.readTask(taskId)).toEqual(closed);
  expect(config.resourceStore.readCancellation(taskId)).toEqual(cancellation);
  expect(config.resourceStore.readControlReceipt(control.controlKey)).toBeNull();
  db.exec("DROP TRIGGER fail_continuation");
  const receipt = reopenLoadedAppTask({ ...control, bus });
  expect(receipt.generation).toBe(cancellation.generation + 1);
  expect(receipt.admissionKey).toBeString();
  expect(config.resourceStore.readTask(taskId)?.spec).toMatchObject({
    parentId: "operations",
    outcome: "Support Linux too",
    executor: "verify",
  });
  expect(config.resourceStore.readTask("mapper-selected-id")).toBeNull();
  const trigger = config.resourceStore.readTrigger(taskId)!;
  expect(trigger.events).toHaveLength(1);
  expect(trigger.event).toMatchObject({ data: { request: { input: control.input } } });
  const mapped = mappings;
  await closeInstalledAppTaskRuntimes(bus);
  closeDb(persistDir);
  bus = eventBus();
  await install();
  config = loadedTaskConfig(f);
  expect(reopenLoadedAppTask({ ...control, bus })).toEqual(receipt);
  expect(mappings).toBe(mapped);
  expect(() =>
    reopenLoadedAppTask({ ...control, bus, input: { kind: "continue", data: { outcome: "Different work" } } }),
  ).toThrow("different operation");
  await reconcileLoadedAppTaskOnce({
    bus,
    appId: "sample",
    taskId,
    dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "human" },
  });
  expect(readAppTaskAdmissionOutcome(config, taskId, receipt.admissionKey!)?.summary).toBe("All platforms pass");
  expect(readAppTaskAdmissionOutcome(config, taskId, "original")?.summary).toBe("Existing platforms pass");
  expect(reopenLoadedAppTask({ ...control, bus })).toEqual(receipt);
  expect(config.resourceStore.readTrigger(taskId)).toBeNull();
  const checks: string[] = [];
  const stopChecks = bus.subscribe((event) => checks.push(event.type));
  try {
    for (let n = 0; n < 3; n++) await reconcileLoadedAppTaskOnce({
      bus, appId: "sample", taskId,
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
    });
    expect(checks).toEqual([]);
  } finally { stopChecks(); }
});

it("retains closed-Task observations as history without treating desired work as an observation", async () => {
  const f = fixture();
  const bus = eventBus();
  const writer = new DbWriter(join(f.root, "state"));
  bus.setPersistenceSubscriber(writer.handler);
  bus.setDeliveryRecorder(writer.recordDelivery);
  const { installed } = await installCoreTaskRuntimes({
    ...options(f, bus),
    installControllers: false,
    appRegistrySnapshot: {
      id: "late-observation",
      generation: 1,
      entries: [{ appDir: f.appDir, definition: definition() }],
    },
  });
  const config = loadedTaskConfig(f);
  const intent = { id: "work/closed", parentId: "operations", outcome: "Build", acceptance: ["Build passes"] };
  observeAppTaskIntent(config, { appAgent: "sample-owner", intent });
  const before = config.resourceStore.readTask(intent.id)!;
  const { cancellation } = cancelLoadedAppTask({
    bus,
    appId: "sample",
    taskId: intent.id,
    expectedGeneration: before.metadata.generation,
    expectedResourceVersion: before.metadata.resourceVersion,
    reason: "Owner ended work",
  });
  const closed = config.resourceStore.readTask(intent.id);
  bus.subscribeDurableRoute((event) => {
    if (event.type !== "sample.observed") return;
    const admitted = admitStandaloneCanonicalAppTaskEvent({
      descriptor: installed[0]!,
      event,
      intent: null,
      targetedTaskId: intent.id,
    });
    expect(admitted.taskIds).toEqual([]);
    expect(admitted.delivery).toMatchObject({ accepted: true });
    return admitted.delivery;
  });
  const event = bus.emit({
    type: "sample.observed",
    source: "fixture",
    owner: "app:sample",
    data: { build: "current", status: "build finished" },
  } as AgentEvent);
  expect(event[EVENT_ROW_ID]).toBeGreaterThan(0);
  expect(event[EVENT_DELIVERY_RESULT]?.accepted).toBe(true);
  bus.redeliverPersisted(event, event[EVENT_ROW_ID]!);
  expect(config.resourceStore.readTask(intent.id)).toEqual(closed);
  expect(config.resourceStore.readTrigger(intent.id)).toBeNull();
  expect(() =>
    admitStandaloneCanonicalAppTaskEvent({
      descriptor: installed[0]!,
      event,
      intent: { ...intent, outcome: "Build with Linux support" },
    }),
  ).toThrow("explicit reopening is required");
  reopenLoadedAppTask({
    bus,
    appId: "sample",
    taskId: intent.id,
    reason: "User requested another build",
    expectedGeneration: cancellation.generation,
    expectedResourceVersion: cancellation.resourceVersion,
    controlKey: "another-build",
  });
  const claim = claimObservedAppTask(config, {
    taskId: intent.id,
    appAgent: "sample-owner",
    handler: "agent:sample-owner",
  });
  if (claim.kind !== "claimed") throw new Error(claim.kind);
  deferAppTask(config, claim, {
    disposition: "waiting",
    summary: "Wait for this build",
    conditions: [
      {
        id: "build",
        type: "sample.observed",
        subject: "build:current",
        expected: { field: "status", equals: "build finished" },
        owner: "app:sample",
      },
    ],
  });
  const peerId = "work/peer";
  observeAppTaskIntent(config, { appAgent: "sample-owner", intent: { ...intent, id: peerId } });
  const peerClaim = claimObservedAppTask(config, {
    taskId: peerId,
    appAgent: "sample-owner",
    handler: "agent:sample-owner",
  });
  if (peerClaim.kind !== "claimed") throw new Error(peerClaim.kind);
  deferAppTask(config, peerClaim, {
    disposition: "waiting",
    summary: "Wait for the observed build",
    conditions: [
      {
        id: "peer-build",
        type: "sample.observed",
        subject: "build:current",
        expected: { field: "status", equals: "build finished" },
        owner: "app:sample",
      },
    ],
  });
  const waiting = config.resourceStore.readTask(intent.id);
  const conditions = config.resourceStore.readTaskConditions(intent.id);
  const stale = admitStandaloneCanonicalAppTaskEvent({
    descriptor: installed[0]!,
    event,
    intent,
    conditionTaskIds: [intent.id, peerId],
  });
  expect(stale.delivery?.accepted).toBe(true);
  expect(stale.taskIds).toEqual([peerId]);
  expect(config.resourceStore.readTaskConditions(peerId)[0]?.status.state).toBe("true");
  expect(config.resourceStore.readTask(intent.id)).toEqual(waiting);
  expect(config.resourceStore.readTaskConditions(intent.id)).toEqual(conditions);
  expect(config.resourceStore.readTrigger(intent.id)).toBeNull();
});

it("shares Task detail, evidence and exact outcome reads through executor capabilities", async () => {
  const f = fixture();
  const bus = eventBus();
  let executed = false;
  await installCoreTaskRuntimes({
    ...options(f, bus),
    installControllers: false,
    appRegistrySnapshot: {
      id: "shared-task-reads",
      generation: 1,
      entries: [{ appDir: f.appDir, definition: definition() }],
    },
    executors: {
      inspect: async ({ read }) => {
        const detail = await read.tasks.get("work/accepted", { acceptedEvidence: { limit: 1 } });
        expect(detail?.acceptedEvidence.page?.items).toHaveLength(1);
        const page = await read.tasks.list({ limit: 1 });
        expect(page.nextCursor).toBeString();
        const nextPage = await read.tasks.list({ limit: 1, cursor: page.nextCursor });
        expect(nextPage.items.length).toBeGreaterThan(0);
        await expect(read.tasks.list({ limit: 101 })).rejects.toThrow("between 1 and 100");
        executed = true;
        return { state: "converged", summary: "Read interfaces agree", facts: [] };
      },
    },
  });
  const config = loadedTaskConfig(f);
  for (const id of ["work/accepted", "work/active", "work/inspect"]) {
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: {
        id,
        parentId: "operations",
        outcome: `Complete ${id}`,
        acceptance: ["Verified"],
        executor: "inspect",
      },
    });
  }
  const claim = claimObservedAppTask(config, { taskId: "work/accepted", appAgent: "sample-owner", handler: "auto" });
  if (claim.kind !== "claimed") throw new Error("Expected claim");
  completeAppTask(config, claim, { summary: "Accepted report", result: { revision: 1 } });
  await reconcileLoadedAppTaskOnce({
    bus,
    appId: "sample",
    taskId: "work/inspect",
    dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
  });
  expect(executed).toBeTrue();
});

it("a Task-owned workflow closes a reviewed child through the common creator capability", async () => {
  const f = fixture();
  const bus = eventBus();
  const workflowDir = join(f.root, "agents", "sample-owner", "workflows");
  mkdirSync(workflowDir, { recursive: true });
  writeFileSync(join(workflowDir, "dispose.ts"), `
export const name = "dispose";
export const description = "Review and dispose a child assignment";
export async function execute(ctx) {
  if (ctx.reconciliation.children.live.length !== 0)
    throw new Error("Creator discovery must be independent of structural children");
  const page = await ctx.read.tasks.created();
  if (page.items.length !== 1) throw new Error("Expected exactly one creator-owned assignment");
  const discovered = page.items[0];
  const child = await ctx.read.tasks.get(discovered.taskId);
  const result = await ctx.closeTask({appId: "sample", taskId: child.id,
    expectedGeneration: child.generation, expectedResourceVersion: child.resourceVersion,
    afterResult: child.acceptedAttempt.id, reason: "Consumed the finite result"});
  if ((await ctx.read.tasks.created()).items.length !== 0) throw new Error("Closed assignment remained in discovery");
  return ctx.done("Child disposition saved", {state: "converged", summary: "Owner accepted the child", facts: [result.status]});
}`);
  await installAppTaskRuntimes({ ...options(f, bus), installControllers: false,
    agentsRoot: join(f.root, "agents"), sharedRoot: join(f.root, "shared"),
    appRegistrySnapshot: { id: "creator-close", generation: 1,
      entries: [{ appDir: f.appDir, definition: definition() }] } });
  const config = loadedTaskConfig(f);
  for (const id of ["work/parent", "work/child"]) observeAppTaskIntent(config, {
    appAgent: "sample-owner", creator: { appId: "sample", taskId: "work/parent" },
    intent: { id, parentId: "operations", outcome: "Review evidence", acceptance: ["Verified"],
      ...(id === "work/parent" ? { workflow: "dispose" } : {}) },
  });
  const child = claimObservedAppTask(config, { taskId: "work/child", appAgent: "sample-owner", handler: "auto" });
  if (child.kind !== "claimed") throw new Error("Expected child claim");
  completeAppTask(config, child, { summary: "Supported no change", facts: ["verified"] });
  await reconcileLoadedAppTaskOnce({ bus, appId: "sample", taskId: "work/parent",
    dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" } });
  expect(readLoadedAppTaskView({ bus, appDir: f.appDir, taskId: "work/child" })).toMatchObject({ status: "closed" });
  expect(readLoadedAppTaskView({ bus, appDir: f.appDir, taskId: "work/parent" })).toMatchObject({
    status: "idle", summary: "Owner accepted the child", facts: ["closed"],
  });
});

it("a parent attempt sees the same queued child lifecycle as exact Task reads", async () => {
  const f = fixture();
  const bus = eventBus();
  let executed = false;
  await installCoreTaskRuntimes({ ...options(f, bus), installControllers: false,
    appRegistrySnapshot: { id: "child-lifecycle", generation: 1,
      entries: [{ appDir: f.appDir, definition: definition() }] },
    executors: { inspect: async (attempt) => {
      const child = attempt.children.live.find(({ taskId }) => taskId === "work/child");
      expect(child).toMatchObject({ status: "pending", readiness: { state: "capacity-blocked" } });
      const detail = await attempt.read.tasks.get("work/child");
      expect(detail?.status).toBe(child?.status);
      expect((await attempt.read.tasks.list({ status: ["pending"] })).items)
        .toEqual([expect.objectContaining({ id: "work/child", status: child!.status })]);
      executed = true;
      return { state: "converged", summary: "Queued child remains owned", facts: ["child:queued"] };
    } },
  });
  const config = loadedTaskConfig(f);
  observeAppTaskIntent(config, { appAgent: "sample-owner", intent: {
    id: "work/parent", parentId: "operations", outcome: "Review child", acceptance: ["Exact state checked"], executor: "inspect",
  } });
  observeAppTaskIntent(config, { appAgent: "sample-owner", intent: {
    id: "work/child", parentId: "work/parent", outcome: "Review each input", acceptance: ["Inputs handled"],
  } });
  const child = claimObservedAppTask(config, { taskId: "work/child", appAgent: "sample-owner", handler: "auto" });
  if (child.kind !== "claimed") throw new Error("Expected child claim");
  completeAppTask(config, child, { summary: "First cycle accepted" });
  recordAppTaskTrigger(config, "work/child", { type: "source.changed", data: { revision: 2 } });
  await reconcileLoadedAppTaskOnce({ bus, appId: "sample", taskId: "work/parent",
    dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" } });
  expect(executed).toBe(true);
  expect(config.resourceStore.readTask("work/child")?.status.phase).toBe("converged");
});

it.each(["waiting", "converged"] as const)("workflow snapshots agree with exact reads for queued %s work", async (phase) => {
  const f = fixture();
  const bus = eventBus();
  const workflowDir = join(f.root, "agents", "sample-owner", "workflows");
  mkdirSync(workflowDir, { recursive: true });
  writeFileSync(join(workflowDir, "inspect-snapshot.ts"), `
export const name = "inspect-snapshot";
export const description = "Compare bounded Task lifecycle views";
export async function execute(ctx) {
  const child = ctx.reconciliation.children.live.find(item => item.taskId === "work/child");
  const snapshot = ctx.reconciliation.taskSnapshot.live.find(item => item.taskId === "work/child");
  const detail = await ctx.read.tasks.get("work/child");
  const listed = (await ctx.read.tasks.list({ status: ["pending"] })).items.find(item => item.id === "work/child");
  if (!snapshot || snapshot.status !== "pending" || snapshot.readiness.state !== "capacity-blocked"
      || snapshot.status !== detail.status || snapshot.status !== child.status || listed?.status !== snapshot.status)
    throw new Error("Task lifecycle views disagree: " + JSON.stringify({child, snapshot, detail, listed}));
  return ctx.done("Task views agree", { state: "converged", summary: "Queued work remains pending", facts: ["views:consistent"] });
}`);
  await installAppTaskRuntimes({ ...options(f, bus), installControllers: false,
    agentsRoot: join(f.root, "agents"), sharedRoot: join(f.root, "shared"),
    appRegistrySnapshot: { id: "snapshot-lifecycle", generation: 1,
      entries: [{ appDir: f.appDir, definition: definition() }] } });
  const config = loadedTaskConfig(f);
  observeAppTaskIntent(config, { appAgent: "sample-owner", intent: {
    id: "work/parent", parentId: "operations", outcome: "Review child", acceptance: ["Exact state checked"],
    workflow: "inspect-snapshot",
  } });
  observeAppTaskIntent(config, { appAgent: "sample-owner", intent: {
    id: "work/child", parentId: "work/parent", outcome: "Review each input", acceptance: ["Inputs handled"],
  } });
  const child = claimObservedAppTask(config, { taskId: "work/child", appAgent: "sample-owner", handler: "auto" });
  if (child.kind !== "claimed") throw new Error("Expected child claim");
  if (phase === "converged") completeAppTask(config, child, { summary: "First cycle accepted" });
  else deferAppTask(config, child, {
    disposition: "waiting", summary: "Await source",
    conditions: [{ id: "source-ready", type: "source.ready", subject: "source:fixture", expected: true,
      owner: "app:source" }],
  });
  recordAppTaskTrigger(config, "work/child", { type: "source.changed", data: { revision: 2 } });
  await reconcileLoadedAppTaskOnce({ bus, appId: "sample", taskId: "work/parent",
    dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" } });
  expect(readLoadedAppTaskView({ bus, appDir: f.appDir, taskId: "work/parent" })).toMatchObject({
    status: "idle", summary: "Queued work remains pending", facts: ["views:consistent"],
  });
  expect(config.resourceStore.readTask("work/child")?.status.phase).toBe(phase);
});

it.each(["converged", "waiting", "incomplete"] as const)("carries explicit earlier input through executor reads and %s settlement", async (state) => {
  const f = fixture();
  const bus = eventBus();
  const taskId = "work/early-input";
  let executed = false;
  await installCoreTaskRuntimes({
    ...options(f, bus), installControllers: false,
    appRegistrySnapshot: { id: "explicit-input", generation: 1,
      entries: [{ appDir: f.appDir, definition: definition() }] },
    executors: { inspect: async ({ read }) => {
      const detail = await read.tasks.get(taskId, { inputKeys: ["earlier"] });
      expect(detail?.inputEvents).toHaveLength(1);
      expect(detail?.inputEvents?.[0]?.event.data.request).toMatchObject({ input: { data: { text: "earlier" } } });
      executed = true;
      const common = { summary: "Reviewed earlier input", facts: ["request:read"] as [string], inputKeys: ["earlier"] };
      return state === "converged" ? { ...common, state } : { ...common, state, report: true };
    } },
  });
  const config = loadedTaskConfig(f);
  observeAppTaskIntent(config, { appAgent: "sample-owner", intent: {
    id: taskId, parentId: "operations", outcome: "Review original input", acceptance: ["Evidence retained"], executor: "inspect",
  } });
  const admit = (key: string) => admitTaskInput(config, {
    appId: "sample", attachment: { kind: "existing", taskId }, idempotencyKey: key,
    inputContext: { id: key, source: { kind: "human", id: "requester" }, input: { kind: "message", data: { text: key } } },
  });
  admit("earlier");
  const first = claimObservedAppTask(config, { taskId, appAgent: "sample-owner", handler: "executor:inspect" });
  if (first.kind !== "claimed") throw new Error(first.kind);
  deferAppTask(config, first, { disposition: "waiting", summary: "Review later", reviewAt: Date.now() + 3_600_000 });
  admit("correction");
  await reconcileLoadedAppTaskOnce({ bus, appId: "sample", taskId,
    dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" } });
  expect(executed).toBe(true);
  const accepted = readAcceptedRuntimeAttempt(config, taskId);
  expect(accepted?.acceptedResult).toMatchObject({ state, inputKeys: ["earlier"] });
  expect(readAppTaskAdmissionOutcome(config, taskId, "earlier", state === "converged" ? "answer" : "report"))
    .toMatchObject({ state, attemptId: accepted!.metadata.id });
  if (state !== "converged") expect(readAppTaskAdmissionOutcome(config, taskId, "earlier")).toBeNull();
});

it("keeps omitted workflows visible, continues unrelated work, and recovers with a supplied runner", async () => {
  // Drive retry eligibility explicitly; fixture setup must not consume the backoff.
  setSystemTime(new Date());
  const f = fixture();
  const bus = eventBus();
  let agentCalls = 0;
  const agents: TaskAgentRunner = {
    available: () => true,
    prepare: async () => true,
    snapshot: () => agents,
    role: (agent) => ({ agent, instructions: "Fixture" }),
    async execute() {
      agentCalls++;
      throw new Error("Host must not select agent recovery for a failed procedure");
    },
  };
  const reported = Promise.withResolvers<unknown>();
  bus.subscribe((event) => {
    if (event.type === "project.task.reconciled" && event.data.taskId === "work/workflow")
      reported.resolve(event.data);
  });
  const base = {
    agents,
    projectsRoot: f.projectsRoot,
    projectRoot: f.root,
    persistDir: join(f.root, "state"),
    bus,
    hostCapacity: new HostCapacity(2),
    installControllers: false,
    appRegistrySnapshot: {
      id: "workflow-boundary:1",
      generation: 1,
      entries: [{ appDir: f.appDir, definition: definition() }],
    },
    executors: {
      fixture: async () => ({ state: "converged" as const, summary: "Independent work completed", facts: [] }),
    },
  };
  await installCoreTaskRuntimes(base);
  const config = loadedTaskConfig(f);
  for (const [id, selection] of [
    ["work/workflow", { workflow: "verify" }],
    ["work/independent", { executor: "fixture" }],
  ] as const) {
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: {
        id,
        parentId: "operations",
        outcome: `Complete ${id}`,
        acceptance: ["Verified"],
        ...selection,
      },
    });
  }
  const run = (taskId: string) =>
    reconcileLoadedAppTaskOnce({
      bus,
      appId: "sample",
      taskId,
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
    });
  await run("work/workflow");
  expect(await reported.promise).toMatchObject({
    taskId: "work/workflow", handler: "workflow:verify", disposition: "retrying",
    summary: expect.stringContaining("workflow runner is not installed"),
  });
  const waiting = config.resourceStore.readTask("work/workflow")!;
  expect(waiting.status.phase).toBe("pending");
  expect(waiting.status.executionRetryAt).toBeGreaterThan(Date.now());
  expect(waiting.status.summary).toContain("workflow runner is not installed");
  const attempts = Object.values(readTaskSnapshot(config).attempts ?? {});
  expect(attempts).toHaveLength(1);
  await run("work/workflow");
  expect(Object.values(readTaskSnapshot(config).attempts ?? {})).toEqual(attempts);
  await run("work/independent");
  expect(readAcceptedRuntimeAttempt(config, "work/independent")?.acceptedResult?.summary).toBe(
    "Independent work completed",
  );

  let calls = 0;
  await installCoreTaskRuntimes({
    ...base,
    workflows: {
      async inspect({ workflow }) {
        expect(workflow).toBe("verify");
        return { available: true, error: null, workspace: "shared" };
      },
      async execute(input) {
        calls++;
        expect(input.attempt.task.id).toBe("work/workflow");
        expect(input.attempt.signal.aborted).toBeFalse();
        expect((await input.attempt.read.tasks.get("work/workflow"))?.status).toBe("running");
        expect("resourceStore" in input.descriptor).toBeFalse();
        expect("manager" in input.source).toBeFalse();
        return {
          handlerResult: { state: "converged", summary: "Verified by supplied runner", facts: [], actions: [] },
          runId: "fixture-run",
        };
      },
    },
  });
  expect(config.resourceStore.readTask("work/workflow")?.status.phase).toBe("pending");
  await run("work/workflow");
  expect(calls).toBe(0);
  advanceRuntimeTaskRetry(config, "work/workflow");
  await run("work/workflow");
  expect(calls).toBe(1);
  expect(agentCalls).toBe(0);
  expect(readAcceptedRuntimeAttempt(config, "work/workflow")).toMatchObject({
    taskGeneration: waiting.metadata.generation,
    acceptedResult: { summary: "Verified by supplied runner" },
  });
  expect(
    Object.values(readTaskSnapshot(config).attempts ?? {}).find((a) => a.metadata.id === attempts[0]!.metadata.id),
  ).toEqual(attempts[0]);
});

it("settles report and useful continuation equivalently for agent and workflow attempts", async () => {
  const f = fixture();
  const bus = eventBus();
  const resultFor = (taskId: string) => ({
    state: "waiting", continue: true as const, report: true as const,
    summary: "Review is blocked while independent checks continue", facts: ["checks:started"],
    conditions: [{ id: `review-${taskId.split("/").at(-1)}`, type: "review.completed", subject: `review:${taskId}`,
      expected: true, owner: "human" }],
  });
  await installCoreTaskRuntimes({
    ...options(f, bus), installControllers: false,
    agents: createTaskAgentRunner({ manager: {
      hasAgent: () => true,
      callAgent: async () => ({ status: "done", sessionId: "agent-session", structuredResult: resultFor("work/agent") }),
    } as never }),
    workflows: {
      async inspect() { return { available: true, error: null, workspace: "shared" }; },
      async execute({ attempt }) {
        // The adapter may retain its proposal as immutable execution evidence.
        return Object.freeze({
          handlerResult: Object.freeze({ ...resultFor(attempt.task.id), actions: [] }),
          runId: "workflow-run",
        });
      },
    },
    appRegistrySnapshot: { id: "agent-workflow-continuation", generation: 1,
      entries: [{ appDir: f.appDir, definition: definition() }] },
  });
  const config = loadedTaskConfig(f);
  for (const [taskId, selection] of [
    ["work/agent", {}], ["work/workflow", { workflow: "review" }],
  ] as const) {
    observeAppTaskIntent(config, { appAgent: "sample-owner", intent: {
      id: taskId, parentId: "operations", outcome: "Wait for review and continue useful checks",
      acceptance: ["Review and checks complete"], ...selection,
    } });
    admitTaskInput(config, {
      appId: "sample", attachment: { kind: "existing", taskId }, idempotencyKey: `input:${taskId}`,
      inputContext: { id: `input:${taskId}`, source: { kind: "human", id: "operator" },
        input: { kind: "review", data: {} } },
    });
    await reconcileLoadedAppTaskOnce({ bus, appId: "sample", taskId,
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" } });
    expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult).toMatchObject({
      state: "waiting", report: true, continue: true,
      summary: "Review is blocked while independent checks continue", facts: ["checks:started"],
    });
    expect(config.resourceStore.readTask(taskId)?.status).toMatchObject({
      phase: "pending", conditionIds: [`review-${taskId.split("/").at(-1)}`],
    });
    expect(readAppTaskAdmissionOutcome(config, taskId, `input:${taskId}`, "report")).toMatchObject({
      state: "waiting", summary: "Review is blocked while independent checks continue",
    });
  }
});

it("retains an App and exact agent work when its agent capability is removed, then restores it", async () => {
  const f = fixture();
  const bus = eventBus();
  const base = {
    projectRoot: f.root,
    projectsRoot: f.projectsRoot,
    persistDir: join(f.root, "state"),
    bus,
    hostCapacity: new HostCapacity(2),
    installControllers: false,
    appRegistrySnapshot: {
      id: "agent-boundary:1",
      generation: 1,
      entries: [{ appDir: f.appDir, definition: definition() }],
    },
  };
  let calls = 0;
  const agents: TaskAgentRunner = {
    available: () => true,
    prepare: async () => true,
    role: (agent) => ({ agent, instructions: "Fixture role" }),
    snapshot: () => agents,
    async execute(input) {
      calls++;
      expect(input.attempt.role.instructions).toBe("Fixture role");
      expect(input.attempt.signal.aborted).toBeFalse();
      expect("resourceStore" in input.descriptor).toBeFalse();
      expect(input).not.toHaveProperty("claim");
      expect(input).not.toHaveProperty("intent");
      expect(input).not.toHaveProperty("declaredOutputPaths");
      expect(input.attempt.task.outcome).toBe("Keep accepted work");
      return {
        handlerResult: { state: "converged", summary: "Current goal verified", facts: [], actions: [] },
        runId: null,
      };
    },
  };
  await installCoreTaskRuntimes({ ...base, agents });
  const config = loadedTaskConfig(f);
  const taskId = "work/agent-removed";
  observeAppTaskIntent(config, {
    appAgent: "sample-owner",
    intent: {
      id: taskId,
      parentId: "operations",
      outcome: "Keep accepted work",
      acceptance: ["Verified"],
    },
  });
  const removed = await installCoreTaskRuntimes(base);
  expect(removed.installed.map((app) => app.id)).toEqual(["sample"]);
  const run = () =>
    reconcileLoadedAppTaskOnce({
      bus,
      appId: "sample",
      taskId,
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
    });
  await run();
  expect(config.resourceStore.readTask(taskId)?.status.phase).toBe("pending");
  const attempts = Object.values(readTaskSnapshot(config).attempts ?? {});
  expect(attempts).toHaveLength(1);
  expect(attempts[0]?.failureReason).toBe("HandlerUnavailable");
  await run();
  expect(Object.values(readTaskSnapshot(config).attempts ?? {})).toEqual(attempts);
  expect(calls).toBe(0);
  await installCoreTaskRuntimes({ ...base, agents });
  expect(config.resourceStore.readTask(taskId)?.status.phase).toBe("pending");
  await run();
  expect(calls).toBe(0);
  advanceRuntimeTaskRetry(config, taskId);
  await run();
  expect(readAcceptedRuntimeAttempt(config, taskId)).toMatchObject({
    taskGeneration: 1,
    acceptedResult: { summary: "Current goal verified" },
  });
  expect(calls).toBe(1);
});

it("releases failed context preparation before later Task events and recovers after repair", async () => {
  const f = fixture();
  const bus = eventBus();
  let roleAvailable = false;
  let calls = 0;
  const agents: TaskAgentRunner = {
    available: () => true,
    prepare: async () => true,
    snapshot: () => agents,
    role(agent) {
      if (!roleAvailable) throw new Error("Role source unavailable");
      return { agent, instructions: "Fixture role" };
    },
    async execute() {
      calls++;
      return {
        handlerResult: { state: "converged", summary: "Recovered after role repair", facts: [], actions: [] },
        runId: null,
      };
    },
  };
  await installCoreTaskRuntimes({
    ...options(f, bus),
    agents,
    installControllers: false,
    appRegistrySnapshot: {
      id: "context-preparation-failure", generation: 1,
      entries: [{ appDir: f.appDir, definition: definition() }],
    },
  });
  const config = loadedTaskConfig(f);
  const taskId = "work/context-recovery";
  observeAppTaskIntent(config, { appAgent: "sample-owner", intent: {
    id: taskId, parentId: "operations", outcome: "Retain work through context failure", acceptance: ["Verified"],
  } });
  const run = () => reconcileLoadedAppTaskOnce({ bus, appId: "sample", taskId,
    dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" } });
  await run();
  expect(calls).toBe(0);
  expect(config.resourceStore.readTask(taskId)?.status).toMatchObject({
    phase: "pending", summary: expect.stringContaining("Role source unavailable"),
  });

  // Once preparation failed, later events must not reach its abandoned observer.
  const cancellationReads = spyOn(AppTaskResourceStore.prototype, "readCancellation");
  const observed = Promise.withResolvers<void>();
  const stop = createAppTaskEvents({
    bus, db: config.resourceStore.db, appId: "sample",
    claim: { taskId, generation: 1, attemptId: "later-observer", agent: "sample-owner" },
  }).onEvent((event) => {
    if (event.type === "app.task.cancelled") observed.resolve();
  });
  try {
    bus.emit({ type: "app.task.cancelled", source: "test", target: { appId: "sample", taskId }, data: {} });
    await observed.promise;
    expect(cancellationReads).not.toHaveBeenCalledWith(taskId);
  } finally {
    stop();
    cancellationReads.mockRestore();
  }
  roleAvailable = true;
  advanceRuntimeTaskRetry(config, taskId);
  await run();
  expect(calls).toBe(1);
  expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult?.summary).toBe("Recovered after role repair");
});

it.each(["needs-agent", "needs-owner"])("rejects obsolete executor %s output visibly without switching handlers", async (state) => {
  const f = fixture();
  const bus = eventBus();
  let executorCalls = 0;
  let agentCalls = 0;
  let corrected = false;
  const agents: TaskAgentRunner = {
    available: () => true,
    prepare: async () => true,
    snapshot: () => agents,
    role: (agent) => ({ agent, instructions: "Fixture" }),
    async execute() {
      agentCalls++;
      throw new Error("The Host must not switch to the agent");
    },
  };
  const reconciled: AgentEvent[] = [];
  bus.subscribe((event) => { if (event.type === "project.task.reconciled") reconciled.push(event); });
  await installCoreTaskRuntimes({
    ...options(f, bus), agents, installControllers: false,
    appRegistrySnapshot: { id: "obsolete-switch", generation: 1, entries: [{ appDir: f.appDir, definition: definition() }] },
    executors: {
      worker: async () => {
        executorCalls++;
        return corrected
          ? { state: "converged", summary: "Procedure repaired", facts: ["checked"] }
          : { state, summary: "Legacy switch", facts: ["needs judgment"] } as never;
      },
    },
  });
  const config = loadedTaskConfig(f);
  const taskId = "work/obsolete-switch";
  observeAppTaskIntent(config, {
    appAgent: "sample-owner",
    intent: { id: taskId, parentId: "operations", outcome: "Measure", acceptance: ["Measured"], executor: "worker" },
    trigger: { type: "measure.requested", eventId: 123 },
  });
  const run = () => reconcileLoadedAppTaskOnce({ bus, appId: "sample", taskId,
    dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" } });
  expect(await run()).toEqual([]);
  const task = config.resourceStore.readTask(taskId)!;
  expect(task.status).toMatchObject({ phase: "pending", executionFailures: 1 });
  expect(task.status.summary).toContain("state must be converged, waiting, or incomplete");
  expect(task.status.executionRetryAt).toBeGreaterThan(Date.now());
  expect(reconciled.at(-1)?.data).toMatchObject({ disposition: "retrying", handler: "executor:worker" });
  expect(config.resourceStore.readTaskContext({ taskIds: [taskId] }).taskTriggers?.[taskId]?.events)
    .toEqual(expect.arrayContaining([expect.objectContaining({ event: { type: "measure.requested", eventId: 123 } })]));
  await run();
  expect(executorCalls).toBe(1);
  corrected = true;
  advanceRuntimeTaskRetry(config, taskId);
  await run();
  expect(executorCalls).toBe(2);
  expect(agentCalls).toBe(0);
  expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult?.summary).toBe("Procedure repaired");
});

it("applies AppTaskPolicy.maxAttemptMs per Task without changing Task generation and rejects unlimited on bounded executors", async () => {
  const f = fixture();
  const bus = eventBus();
  const observedAgentTimeouts: number[] = [];
  const observedWorkflowTimeouts: number[] = [];
  const observedCodexMaxAttempt: Array<number | "unlimited" | undefined> = [];
  let codexPolicy: number | "unlimited" | undefined = 3 * 60 * 60_000;
  let agentPolicy: number | "unlimited" | undefined = 12_000;

  const agents: TaskAgentRunner = {
    available: () => true,
    prepare: async () => true,
    snapshot: () => agents,
    role: (agent) => ({ agent, instructions: "Fixture" }),
    async execute(input) {
      observedAgentTimeouts.push(input.executionTimeoutMs);
      return {
        handlerResult: { state: "converged", summary: "Agent finished", facts: [], actions: [] },
        runId: "agent-run",
      };
    },
  };

  await installCoreTaskRuntimes({
    ...options(f, bus),
    agents,
    installControllers: false,
    workflows: {
      async inspect() {
        return { available: true, error: null, workspace: "shared" };
      },
      async execute(input) {
        observedWorkflowTimeouts.push(input.executionTimeoutMs);
        return {
          handlerResult: { state: "converged", summary: "Workflow finished", facts: [], actions: [] },
          runId: "workflow-run",
        };
      },
    },
    executors: {
      "codex-goal": async (attempt) => {
        observedCodexMaxAttempt.push(attempt.maxAttemptMs);
        return { state: "converged", summary: "Codex finished", facts: ["codex:ok"] };
      },
    },
    appRegistrySnapshot: {
      id: "task-max-attempt-policy",
      generation: 1,
      entries: [
        {
          appDir: f.appDir,
          definition: {
            ...definition(),
            tasks: {
              ...definition().tasks,
              maxAttemptMs(task) {
                // Mutating the defensive copy must not affect stored Task state.
                (task as { outcome: string }).outcome = "mutated";
                if (task.executor === "codex-goal") return codexPolicy;
                if (task.workflow) return 25_000;
                return agentPolicy;
              },
            },
          },
        },
      ],
    },
  });

  const config = loadedTaskConfig(f);
  for (const intent of [
    { id: "work/codex", parentId: "operations", outcome: "Long campaign", acceptance: ["Done"], executor: "codex-goal" },
    { id: "work/workflow", parentId: "operations", outcome: "Workflow check", acceptance: ["Done"], workflow: "verify" },
    { id: "work/agent", parentId: "operations", outcome: "Bounded review", acceptance: ["Done"] },
  ] as const) {
    observeAppTaskIntent(config, { appAgent: "sample-owner", intent, trigger: { type: "run.requested", eventId: 1 } });
  }

  const run = (taskId: string) =>
    reconcileLoadedAppTaskOnce({
      bus,
      appId: "sample",
      taskId,
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
    });

  await run("work/codex");
  await run("work/workflow");
  await run("work/agent");
  expect(observedCodexMaxAttempt).toEqual([3 * 60 * 60_000]);
  expect(observedWorkflowTimeouts).toEqual([25_000]);
  expect(observedAgentTimeouts).toEqual([12_000]);
  expect(config.resourceStore.readTask("work/codex")?.spec.outcome).toBe("Long campaign");
  expect(config.resourceStore.readTask("work/codex")?.metadata.generation).toBe(1);

  // Changing policy to "unlimited" applies on the next wake without bumping generation.
  codexPolicy = "unlimited";
  observeAppTaskIntent(config, {
    appAgent: "sample-owner",
    intent: { id: "work/codex", parentId: "operations", outcome: "Long campaign", acceptance: ["Done"], executor: "codex-goal" },
    trigger: { type: "run.requested", eventId: 2 },
  });
  expect(config.resourceStore.readTask("work/codex")?.metadata.generation).toBe(1);
  await run("work/codex");
  expect(observedCodexMaxAttempt).toEqual([3 * 60 * 60_000, "unlimited"]);

  // Bounded executors reject "unlimited" cleanly as an attempt failure instead of crashing.
  agentPolicy = "unlimited";
  observeAppTaskIntent(config, {
    appAgent: "sample-owner",
    intent: { id: "work/agent", parentId: "operations", outcome: "Bounded review", acceptance: ["Done"] },
    trigger: { type: "run.requested", eventId: 3 },
  });
  await run("work/agent");
  expect(observedAgentTimeouts).toEqual([12_000]);
  expect(config.resourceStore.readTask("work/agent")?.status).toMatchObject({
    phase: "pending",
    executionFailures: 1,
    summary: expect.stringContaining("agent executor requires a bounded maxAttemptMs"),
  });
});

it("enforces numeric AppTaskPolicy.maxAttemptMs through the real workflow runner even when the workflow declares a longer timeout", async () => {
  const f = fixture();
  const bus = eventBus();
  const persistDir = join(f.root, "state");
  const agentsRoot = join(f.root, "agents");
  const sharedRoot = join(f.root, "shared");
  const workflowDir = join(agentsRoot, "sample-owner", "workflows");
  mkdirSync(workflowDir, { recursive: true });
  mkdirSync(sharedRoot, { recursive: true });
  writeFileSync(
    join(workflowDir, "slow.ts"),
    `export const name = "slow";
export const description = "Declares a 60s timeout that must still respect AppTaskPolicy.maxAttemptMs";
export const executionTimeoutMs = 60_000;
export async function execute(ctx) {
  await new Promise((_resolve, reject) => {
    ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  return ctx.done("unreachable");
}`,
  );
  await installCoreTaskRuntimes({
    ...options(f, bus),
    persistDir,
    agentsRoot,
    sharedRoot,
    installControllers: false,
    workflows: createTaskWorkflowRunner({ manager: {} as never, bus }),
    appRegistrySnapshot: {
      id: "workflow-ceiling-policy",
      generation: 1,
      entries: [
        {
          appDir: f.appDir,
          definition: { ...definition(), tasks: { ...definition().tasks, maxAttemptMs: 80 } },
        },
      ],
    },
  });
  const config = loadedTaskConfig(f);
  observeAppTaskIntent(config, {
    appAgent: "sample-owner",
    intent: { id: "work/slow-workflow", parentId: "operations", outcome: "Bound slow workflow", acceptance: ["Done"], workflow: "slow" },
    trigger: { type: "run.requested", eventId: 1 },
  });
  const startedAt = Date.now();
  await reconcileLoadedAppTaskOnce({
    bus,
    appId: "sample",
    taskId: "work/slow-workflow",
    dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
  });
  expect(Date.now() - startedAt).toBeLessThan(5_000);
  expect(config.resourceStore.readTask("work/slow-workflow")?.status).toMatchObject({
    phase: "pending",
    executionFailures: 1,
    summary: expect.stringContaining("timed out"),
  });
});

function activateTaskResources(config: AppTaskContext, persistDir: string, appId = "sample"): AppTaskContext {
  const tree = readTaskSnapshot(config);
  tree.project ||= appId;
  const finalLifecycle = tree.project_lifecycle === "paused" ? "paused" : "active";
  tree.project_lifecycle = "paused";
  const sourceRevision = `test:${appId}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const staging = AppTaskResourceStore.fromDb(getDb(persistDir), appId);
  staging.bootstrapSnapshot(tree, sourceRevision);
  staging.setProjectLifecycle(finalLifecycle);
  const active = AppTaskResourceStore.activeFromDb(getDb(persistDir), appId);
  if (!active) throw new Error(`expected active resource store for ${appId}`);
  return appTaskContext({
    appDir: config.appDir,
    projectDir: config.projectDir,
    agent: config.agent,
    maxConcurrent: config.maxConcurrent,
    resourceStore: active,
  });
}

function gitResidueFixture() {
  const root = join(tmpdir(), `app-task-residue-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  roots.push(root);
  mkdirSync(root, { recursive: true });
  execFileSync("git", ["init", "-b", "main", root]);
  execFileSync("git", ["-C", root, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", root, "config", "user.name", "Test"]);
  writeFileSync(join(root, "tracked.txt"), "tracked baseline\n");
  writeFileSync(join(root, "concurrent-index.txt"), "index baseline\n");
  execFileSync("git", ["-C", root, "add", "."]);
  execFileSync("git", ["-C", root, "commit", "-m", "baseline"]);
  return root;
}

describe("canonical direct-agent residue cleanup", () => {
  it("restores agent file and index edits that remain unchanged since planning", async () => {
    const projectDir = gitResidueFixture();
    writeFileSync(join(projectDir, "preexisting.txt"), "preexisting baseline\n");
    const guard = await beginCanonicalAgentResidueGuard({ appDir: projectDir, projectDir, workspaceDir: projectDir });

    writeFileSync(join(projectDir, "tracked.txt"), "agent edit\n");
    writeFileSync(join(projectDir, "preexisting.txt"), "agent changed preexisting\n");
    writeFileSync(join(projectDir, "created.txt"), "agent created\n");
    execFileSync("git", ["-C", projectDir, "add", "tracked.txt"]);

    const plan = await planCanonicalAgentResidueCleanup(guard);
    const restored = await applyCanonicalAgentResidueCleanup(plan);

    expect(restored).toContain("file:tracked.txt");
    expect(restored).toContain("file:preexisting.txt");
    expect(restored).toContain("file:created.txt");
    expect(restored).toContain("index");
    expect(readFileSync(join(projectDir, "tracked.txt"), "utf8")).toBe("tracked baseline\n");
    expect(readFileSync(join(projectDir, "preexisting.txt"), "utf8")).toBe("preexisting baseline\n");
    expect(existsSync(join(projectDir, "created.txt"))).toBe(false);
    expect(execFileSync("git", ["-C", projectDir, "status", "--porcelain"], { encoding: "utf8" })).toBe(
      "?? preexisting.txt\n",
    );
  });

  it("preserves concurrent file and index edits while applying other planned cleanup", async () => {
    const projectDir = gitResidueFixture();
    const guard = await beginCanonicalAgentResidueGuard({ appDir: projectDir, projectDir, workspaceDir: projectDir });

    writeFileSync(join(projectDir, "tracked.txt"), "agent edit\n");
    writeFileSync(join(projectDir, "created.txt"), "agent created\n");
    execFileSync("git", ["-C", projectDir, "add", "tracked.txt"]);
    const plan = await planCanonicalAgentResidueCleanup(guard);

    writeFileSync(join(projectDir, "tracked.txt"), "concurrent file edit\n");
    writeFileSync(join(projectDir, "concurrent-index.txt"), "concurrent index edit\n");
    execFileSync("git", ["-C", projectDir, "add", "concurrent-index.txt"]);
    const restored = await applyCanonicalAgentResidueCleanup(plan);

    expect(restored).toEqual(["file:created.txt"]);
    expect(readFileSync(join(projectDir, "tracked.txt"), "utf8")).toBe("concurrent file edit\n");
    expect(execFileSync("git", ["-C", projectDir, "diff", "--cached", "--name-only"], { encoding: "utf8" })).toBe(
      "concurrent-index.txt\ntracked.txt\n",
    );
  });

  it("rejects only converged direct-agent results whose edits were restored", async () => {
    const converged = {
      state: "converged" as const,
      summary: "claimed convergence",
      facts: ["agent-result"],
      actions: [],
    };
    expect(rejectConvergedDirectAgentResidue(converged, ["file:tracked.txt"])).toMatchObject({
      state: "error",
      facts: ["agent-result", "agent-residue-restored:file:tracked.txt"],
    });
    expect(rejectConvergedDirectAgentResidue(converged, [])).toBe(converged);

    const worktree = join(projectDirForBypass(), "workflow-output.txt");
    writeFileSync(worktree, "mutation-capable output\n");
    expect(await planCanonicalAgentResidueCleanup(null)).toBeNull();
    expect(await applyCanonicalAgentResidueCleanup(null)).toEqual([]);
    expect(readFileSync(worktree, "utf8")).toBe("mutation-capable output\n");
  });
});

describe("App Task persisted prompt context", () => {
  it("shows the executor the exact accepted wait before it judges feedback", () => {
    const f = fixture();
    const persistDir = join(f.root, "state");
    const config = loadedTaskConfig(f, persistDir);
    const taskIntent = {
      id: "work/focused-feedback",
      parentId: "operations",
      outcome: "Resolve the human concern on this Task",
      acceptance: ["The concern is resolved"],
      agent: "sample-owner",
    };
    observeAppTaskIntent(config, { intent: taskIntent, appAgent: "sample-owner" });
    const claim = claimObservedAppTask(config, {
      taskId: taskIntent.id,
      appAgent: "sample-owner",
      handler: "agent:sample-owner",
    });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    createAppInboxItem(getDb(persistDir), {
      id: "existing-proof",
      appId: "gym",
      source: { kind: "app", id: "sample" },
      input: { kind: "probe", data: { value: "compare current behavior" } },
      now: 1,
    });
    const dependencyClaim = claimAppInboxItem(getDb(persistDir), "existing-proof", "gym", 1_000, 2);
    if (!dependencyClaim) throw new Error("expected dependency claim");
    expect(
      waitAppInboxClaim(
        getDb(persistDir),
        dependencyClaim,
        { kind: "task", id: "runtime/regression-run/existing-proof" },
        { now: 3 },
      ),
    ).toBe(true);
    expect(
      deferAppTask(config, claim, {
        disposition: "waiting",
        summary: "Gym is comparing current behavior",
        facts: ["comparison requested"],
        conditions: [
          {
            id: "app-request:existing-proof",
            type: "app.dependency.updated",
            subject: "id:existing-proof",
            expected: { field: "status", equals: "done" },
            owner: "app:gym",
          },
        ],
      }),
    ).toMatchObject({ status: "applied" });
    const resourceStore = config.resourceStore;

    expect(readAppTaskWaitPromptContext(resourceStore, getDb(persistDir), taskIntent.id)).toMatchObject({
      open: [
        {
          conditionId: "app-request:existing-proof",
          type: "app.dependency.updated",
          state: "unknown",
          dependency: {
            requestId: "existing-proof",
            appId: "gym",
            status: "handling",
            resolvedTaskId: "runtime/regression-run/existing-proof",
          },
        },
      ],
    });
  });
});

function projectDirForBypass(): string {
  const root = join(tmpdir(), `app-task-workflow-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  roots.push(root);
  mkdirSync(root, { recursive: true });
  return root;
}

describe("canonical App task runtime", () => {
  it("routes recurring exact-target schedule facts through the persistent Task mutation boundary", async () => {
    const f = fixture();
    const bus = eventBus();
    const persistDir = join(f.root, "state");
    let now = 14_400_001;
    setSystemTime(new Date(now));
    const scheduledDefinition = (schedules: NonNullable<AppDefinition["schedules"]>) =>
      defineApp({ ...definition(), schedules });
    let currentDefinition = scheduledDefinition([]);
    const discover = async () => [{ appDir: f.appDir, definition: currentDefinition }];
    const registry = new AppRegistry(discover);
    await registry.reload();
    const writer = new DbWriter(persistDir);
    bus.setPersistenceSubscriber(writer.handler);
    bus.setDeliveryRecorder(writer.recordDelivery);
    const startGate = Promise.withResolvers<void>();
    await installAppTaskRuntimes({
      ...options(f, bus),
      persistDir,
      startAfter: startGate.promise,
      appRegistrySnapshot: registry.snapshot(),
    });
    const config = loadedTaskConfig(f, persistDir);
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: {
        id: "work/recurring",
        parentId: "operations",
        outcome: "Review the recurring source",
        acceptance: ["Each configured observation is reviewed"],
        agent: "sample-owner",
      },
    });
    const initial = claimObservedAppTask(config, {
      taskId: "work/recurring",
      appAgent: "sample-owner",
      handler: "agent:sample-owner",
    });
    if (initial.kind !== "claimed") throw new Error("expected initial recurring Task claim");
    deferAppTask(config, initial, {
      disposition: "waiting",
      summary: "Waiting on the legacy one-shot timer",
      conditions: [
        {
          id: "legacy-timer",
          type: "time.reached",
          subject: "time:2030-01-01T00:00:00.000Z",
          expected: true,
          owner: "app:sample",
        },
      ],
    });
    const db = getDb(persistDir);
    const inbox = await startAppInboxRuntime({
      registry,
      db,
      bus,
      admitTaskEvent: ({ appId, event, intent, targetedTaskId, conditionTaskIds }) =>
        admitLoadedCanonicalAppTaskEvent({ bus, appId, event, intent, targetedTaskId, conditionTaskIds }),
      previewTaskEvent: ({ appId, event, targetedTaskId }) =>
        previewLoadedCanonicalAppTaskEvent({ bus, appId, event, targetedTaskId }),
      previewTaskEventRoutes: ({ event }) => previewLoadedCanonicalAppTaskEventRoutes({ bus, event }),
      now: () => now,
      scanIntervalMs: 1_000_000,
    });
    const schedule = {
      id: "recurring-review",
      intervalMs: 14_400_000,
      event: {
        type: "project.task.tick",
        data: {},
        target: { appId: "sample", taskId: "work/recurring" },
      },
    } as const;
    const service = new HumanTaskService(db, registry);
    const eventCount = () =>
      Number(
        (db.prepare("SELECT COUNT(*) AS count FROM events WHERE event_type = 'project.task.tick'").get() as {
          count: number;
        }).count,
      );
    try {
      expect(service.getTask({ appId: "sample", taskId: "work/recurring" })).toMatchObject({ recurring: false });
      const before = config.resourceStore.readTask("work/recurring")!;

      currentDefinition = scheduledDefinition([schedule]);
      await inbox.reload();
      expect(service.getTask({ appId: "sample", taskId: "work/recurring" })).toMatchObject({
        recurring: true,
        recurrence: { cadenceMs: 14_400_000, nextRunAt: "1970-01-01T08:00:00.000Z" },
      });
      expect(service.listTasks({ appId: "sample" }).items[0]).toMatchObject({
        taskId: "work/recurring",
        recurring: true,
        recurrence: { cadenceMs: 14_400_000 },
      });
      inbox.scanNow();
      expect(eventCount()).toBe(0);

      now = 28_800_001;
      setSystemTime(new Date(now));
      inbox.scanNow();
      expect(eventCount()).toBe(1);
      const afterWake = config.resourceStore.readTask("work/recurring")!;
      expect(afterWake.metadata).toMatchObject({ id: before.metadata.id, generation: before.metadata.generation });
      expect(afterWake.metadata.resourceVersion).toBeGreaterThan(before.metadata.resourceVersion);
      expect(afterWake.status.phase).toBe("waiting");
      expect(config.resourceStore.readTaskForView("work/recurring")?.phase).toBe("pending");
      expect(config.resourceStore.readTrigger("work/recurring")?.event).toMatchObject({
        type: "project.task.tick",
        data: { idempotencyKey: "schedule:sample:recurring-review:2" },
      });
      expect(config.resourceStore.readTaskConditions("work/recurring")).toMatchObject([
        { metadata: { id: "legacy-timer" }, status: { state: "unknown" } },
      ]);
      expect(db.prepare("SELECT COUNT(*) AS count FROM app_inbox_items").get()).toEqual({ count: 0 });
      expect(Object.keys(readTaskSnapshot(config).resources ?? {})).toEqual(["work/recurring"]);
      expect(db.prepare("SELECT status FROM app_event_admission_plans").all()).toEqual([{ status: "completed" }]);

      inbox.scanNow();
      expect(eventCount()).toBe(1);
      expect(db.prepare("SELECT COUNT(*) AS count FROM app_event_admission_plans").get()).toEqual({ count: 1 });

      const retire = claimObservedAppTask(config, {
        taskId: "work/recurring",
        appAgent: "sample-owner",
        handler: "agent:sample-owner",
      });
      if (retire.kind !== "claimed") throw new Error("expected scheduled recurring Task claim");
      expect(
        completeAppTask(config, retire, {
          summary: "Configured recurrence replaced the legacy timer",
          facts: ["schedule:sample:recurring-review"],
          actions: [
            {
              kind: "retire-condition",
              conditionId: "legacy-timer",
              expectedConditionGeneration: 1,
              reason: "The exact-target schedule is durably admitted",
            },
          ],
        }),
      ).toMatchObject({ status: "applied", actionsApplied: ["retired condition legacy-timer generation 1"] });
      expect(config.resourceStore.readTaskConditions("work/recurring")).toEqual([]);
      expect(config.resourceStore.readTask("work/recurring")?.status.phase).toBe("converged");

      now = 43_200_001;
      setSystemTime(new Date(now));
      inbox.scanNow();
      expect(eventCount()).toBe(2);
      const steady = config.resourceStore.readTask("work/recurring")!;
      expect(steady.metadata.generation).toBe(before.metadata.generation);
      expect(steady.status.phase).toBe("converged");
      expect(config.resourceStore.readTaskForView("work/recurring")?.phase).toBe("pending");
      const steadyClaim = claimObservedAppTask(config, {
        taskId: "work/recurring",
        appAgent: "sample-owner",
        handler: "agent:sample-owner",
      });
      if (steadyClaim.kind !== "claimed") throw new Error("expected steady recurring Task claim");
      expect(completeAppTask(config, steadyClaim, { summary: "Reviewed the next configured slot" }).status).toBe(
        "applied",
      );

      currentDefinition = scheduledDefinition([{ ...schedule, enabled: false }]);
      await inbox.reload();
      expect(service.getTask({ appId: "sample", taskId: "work/recurring" })).toMatchObject({ recurring: false });
      currentDefinition = scheduledDefinition([]);
      await inbox.reload();
      expect(service.listTasks({ appId: "sample" }).items[0]).toMatchObject({ recurring: false });
      now = 57_600_001;
      setSystemTime(new Date(now));
      inbox.scanNow();
      expect(eventCount()).toBe(2);
    } finally {
      inbox.close();
      startGate.resolve();
    }
  });

  it("explains rejected dependencies, preserves existing waits, and admits a corrected input", () => {
    const f = fixture();
    const bus = eventBus();
    let requests = 0;
    bus.subscribe((event) => {
      if (event.type === "app.input.requested") {
        requests++;
        return { accepted: true, by: "test-app-inbox", route: "direct" };
      }
    });
    const config = loadedTaskConfig(f);
    const taskId = "work/invalid-owner";
    observeAppTaskIntent(config, {
      intent: { id: taskId, parentId: "operations", outcome: "Obtain a review", acceptance: ["Reviewed"] },
      appAgent: "sample-owner",
    });
    const initial = claimObservedAppTask(config, { taskId, appAgent: "sample-owner", handler: "agent" });
    if (initial.kind !== "claimed") throw new Error("expected initial claim");
    deferAppTask(config, initial, {
      disposition: "waiting",
      summary: "Independent approval remains open",
      conditions: [
        {
          id: "approval",
          type: "approval.updated",
          subject: "id:release",
          expected: { field: "approved", equals: true },
          owner: "human",
        },
      ],
    });
    recordAppTaskTrigger(config, taskId, { type: "review.requested", eventId: 1001 });
    const claim = claimObservedAppTask(config, { taskId, appAgent: "sample-owner", handler: "agent" });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    const target = defineApp({
      id: "evaluation",
      version: 1,
      agent: "evaluator",
      tasks: {},
      conversation: { mode: "task", inputKinds: ["message"] },
      inputSchema: Type.Union([
        Type.Object({
          kind: Type.Literal("review"),
          data: Type.Object({ purpose: Type.Union([Type.Literal("outcome"), Type.Literal("ongoing")]) }),
        }),
        Type.Object({ kind: Type.Literal("message"), data: Type.Object({ text: Type.String() }) }),
      ]),
      task: () => ({ kind: "existing", taskId: "review/current" }),
    });
    const opts = {
      ...options(f, bus),
      appRegistrySnapshot: {
        id: "dependency:1",
        generation: 1,
        entries: [{ appDir: join(f.projectsRoot, "evaluation.app"), definition: target }],
      },
    };
    const descriptor = {
      id: "sample",
      appDir: f.appDir,
      projectDir: f.appDir,
      agent: "sample-owner",
      app: definition(),
      reconciliationPaused: true,
      resourceStore: config.resourceStore,
    };
    const dependency = (purpose: string) => ({
      id: "review",
      appId: "evaluation",
      input: { kind: "review", data: { purpose } },
    });
    const before = readTaskSnapshot(config);
    const host = new AppInboxHost({ db: config.resourceStore.db, apps: [target] });
    let directError = "";
    try {
      host.admit({ appId: "evaluation", source: { kind: "app", id: "sample" }, input: dependency("invalid").input });
    } catch (error) {
      directError = (error as Error).message;
    }
    expect(directError).toContain("/data/purpose");
    expect(directError).toContain('"allowedValue":"outcome"');
    expect(directError).toContain('"allowedValue":"ongoing"');
    expect(() => admitTaskAppDependencies({ opts, descriptor, claim, dependencies: [dependency("invalid")] })).toThrow(
      directError,
    );
    expect(listAppInboxItems(config.resourceStore.db)).toEqual([]);
    expect(readTaskSnapshot(config)).toEqual(before);
    expect(requests).toBe(0);
    const conditions = admitTaskAppDependencies({ opts, descriptor, claim, dependencies: [dependency("outcome")] });
    expect(conditions).toHaveLength(1);
    expect(requests).toBe(1);
    const conversational = {
      id: "help",
      appId: "evaluation",
      input: { kind: "message", data: { text: "Review this" } },
    };
    expect(admitTaskAppDependencies({ opts, descriptor, claim, dependencies: [conversational] })).toHaveLength(1);
    expect(requests).toBe(2);
    expect(readTaskSnapshot(config).conditions?.approval).toEqual(before.conditions?.approval);
    // Exact ordinary-Task input bypasses new-work mapping, including when its
    // kind is also supported for a direct Conversation.
    expect(
      admitTaskAppDependencies({
        opts,
        descriptor,
        claim,
        dependencies: [{ ...conversational, id: "help-exact", taskId: "review/current" }],
      }),
    ).toHaveLength(1);
    host.close();
  });

  it.each(["live", "restart", "lost-feedback"] as const)(
    "routes a retained text request through ordinary work and answers the original ask (%s)",
    async (route) => {
      const f = fixture();
      const persistDir = join(f.root, "state");
      let bus = eventBus();
      let host: AppInboxHost;
      let loseFeedback = route === "lost-feedback";
      const feedback: AgentEvent[] = [];
      const app = defineApp({
        ...definition(),
        conversation: { mode: "task", inputKinds: ["message"], conversationId: "sample:primary" },
        inputSchema: Type.Union([
          Type.Object({ kind: Type.Literal("message"), data: Type.Object({ text: Type.String() }) }),
          Type.Object({ kind: Type.Literal("review"), data: Type.Object({ text: Type.String() }) }),
        ]),
        task: () => ({
          kind: "desired",
          intent: {
            id: "work/repair",
            parentId: "operations",
            outcome: "Return the repair decision",
            acceptance: ["Decision verified"],
          },
        }),
      });
      const runtimeOptions = () => ({
        ...options(f, bus),
        installControllers: false,
        appRegistrySnapshot: { id: "repair-return", generation: 1, entries: [{ appDir: f.appDir, definition: app }] },
      });
      const config = () => loadedTaskConfig(f);
      const descriptor = () => ({
        id: "sample",
        appDir: f.appDir,
        projectDir: f.appDir,
        agent: "sample-owner",
        app,
        reconciliationPaused: true,
        resourceStore: config().resourceStore,
      });
      const install = async () => {
        await installCoreTaskRuntimes(runtimeOptions());
        host = new AppInboxHost({
          db: getDb(persistDir),
          apps: [app],
          attachTask: (input) => admitTaskInput(config(), input),
          admitConversation: () => {
            throw new Error("Delegated work must not become a Conversation");
          },
          readDependency: (input) => createAppTaskCapability({ bus }).readDependency({ ...input, appDir: f.appDir }),
          onRequestUpdated(item, result, status) {
            if (loseFeedback) throw new Error("Synthetic lost feedback");
            const event = appInputFeedbackEvent(item, result, status)!;
            feedback.push(event);
            admitLoadedCanonicalAppTaskEvent({ bus, appId: "sample", event, intent: null });
            return true;
          },
        });
        bus.subscribe((event) => {
          if (event.type !== "app.input.requested") return;
          const received = host.admit({
            id: String(event.data.requestId),
            appId: "sample",
            source: { kind: "app", id: "sample" },
            input: event.data.input as { kind: string; data: unknown },
            idempotencyKey: String(event.data.idempotencyKey),
          });
          host.recoverAdmission(received.item.id);
          return { accepted: true, by: "fixture-inbox", route: "direct" };
        });
      };
      const restart = async () => {
        host.close();
        await closeInstalledAppTaskRuntimes(bus);
        closeDb(persistDir);
        bus = eventBus();
        await install();
      };
      const claim = (taskId: string) => {
        const result = claimObservedAppTask(config(), { taskId, appAgent: "sample-owner", handler: "agent" });
        if (result.kind !== "claimed") throw new Error(`Expected claim, got ${result.kind}`);
        return result;
      };
      await install();
      try {
        admitTaskInput(config(), {
          appId: "sample",
          attachment: {
            kind: "desired",
            intent: {
              id: "work/caller",
              parentId: "operations",
              outcome: "Restore the source",
              acceptance: ["Verified recovery"],
            },
          },
          idempotencyKey: "ask:original",
          inputContext: {
            id: "original",
            source: { kind: "human", id: "owner" },
            input: { kind: "review", data: { text: "Restore the source" } },
          },
        });
        // Retained input from an older Host: durable provenance exists, but no
        // receiver has executed or attached its text input.
        const saved = createAppInboxItem(getDb(persistDir), {
          id: "saved-help",
          appId: "sample",
          source: { kind: "app", id: "sample" },
          creator: { appId: "sample", taskId: "work/caller" },
          idempotencyKey: "saved-help",
          input: { kind: "message", data: { text: "Need the repair decision" } },
        }).item;
        deferAppTask(config(), claim("work/caller"), {
          disposition: "waiting",
          summary: "Awaiting decision",
          conditions: [
            {
              id: "app-request:saved-help",
              type: "app.dependency.updated",
              subject: "id:saved-help",
              expected: { field: "status", equals: "done" },
              owner: "app:sample",
            },
          ],
        });
        if (route === "restart") await restart();
        if (route === "live") {
          expect(() =>
            host.admit({
              id: saved.id,
              appId: saved.appId,
              source: saved.source,
              idempotencyKey: saved.idempotencyKey,
              input: { kind: "message", data: { text: "Changed meaning" } },
            }),
          ).toThrow("different input");
          expect(
            host.admit({
              id: saved.id,
              appId: saved.appId,
              source: saved.source,
              idempotencyKey: saved.idempotencyKey,
              input: saved.input,
              originEventId: 1001,
            }).created,
          ).toBe(false);
          expect(host.get(saved.id)?.status).toBe("pending");
          host.recoverAdmission(saved.id);
        } else await host.recoverAdmissions();
        expect(host.get(saved.id)).toMatchObject({
          id: saved.id,
          creator: saved.creator,
          status: "handling",
          waitingOn: { kind: "task", id: "work/repair" },
          taskAdmissionKey: `task:${saved.id}`,
        });
        expect(host.get(saved.id)?.executionTaskId).toBeUndefined();
        expect(feedback).toHaveLength(0);
        expect(readAppTaskAdmissionOutcome(config(), "work/caller", "ask:original")).toBeNull();
        expect(listAppInboxItems(getDb(persistDir))).toHaveLength(1);
        completeAppTask(config(), claim("work/repair"), {
          summary: "Decision obtained",
          result: { decision: "repair" },
        });
        await host.refreshTaskResults("sample", "work/repair");
        expect(host.get(saved.id)?.status).toBe("done");
        if (loseFeedback) {
          expect(feedback).toHaveLength(0);
          loseFeedback = false;
        } else expect(feedback).toHaveLength(1);
        await restart();
        recoverTaskConditions(runtimeOptions(), descriptor(), config());
        const continued = claim("work/caller");
        expect(JSON.stringify(continued.events)).toContain('"decision":"repair"');
        expect(readAppTaskAdmissionOutcome(config(), "work/caller", "ask:original")).toBeNull();
        completeAppTask(config(), continued, {
          summary: "Applied decision and verified the source",
          facts: ["source:healthy"],
          inputKeys: ["ask:original"],
        });
        expect(readAppTaskAdmissionOutcome(config(), "work/caller", "ask:original")?.attemptId).toBe(
          continued.attemptId,
        );
        expect(config().resourceStore.isCancelled("work/caller")).toBe(false);
      } finally {
        host!.close();
      }
    },
  );

  it("rejects a dependency when the configured registry has no target Apps", () => {
    const f = fixture();
    const bus = eventBus();
    const config = loadedTaskConfig(f);
    observeAppTaskIntent(config, {
      intent: {
        id: "work/missing-owner",
        parentId: "operations",
        outcome: "Use one installed accountable App",
        acceptance: ["The target is installed"],
      },
      appAgent: "sample-owner",
    });
    const claim = claimObservedAppTask(config, {
      taskId: "work/missing-owner",
      appAgent: "sample-owner",
      handler: "agent:sample-owner",
    });
    if (claim.kind !== "claimed") throw new Error("expected claim");

    expect(() =>
      admitTaskAppDependencies({
        opts: {
          ...options(f, bus),
          appRegistrySnapshot: { id: "empty:1", generation: 1, entries: [] },
        },
        descriptor: {
          id: "sample",
          appDir: f.appDir,
          projectDir: f.appDir,
          agent: "sample-owner",
          app: definition(),
          reconciliationPaused: true,
        },
        claim,
        dependencies: [{ id: "review", appId: "evaluation", input: { kind: "review", data: {} } }],
      }),
    ).toThrow("targets unavailable App evaluation");
  });

  it("does not publish a dependency requested from a stale task result", () => {
    const f = fixture();
    const bus = eventBus();
    const config = activateTaskResources(
      appTaskTestContext({
        appDir: f.appDir,
        agent: "sample-owner",
        maxConcurrent: 1,
      }),
      join(f.root, "state"),
    );
    const resourceStore = config.resourceStore;
    observeAppTaskIntent(config, {
      intent: {
        id: "work/stale-dependency",
        parentId: "operations",
        outcome: "Use current facts before requesting review",
        acceptance: ["Only a current result can request review"],
      },
      appAgent: "sample-owner",
    });
    const claim = claimObservedAppTask(config, {
      taskId: "work/stale-dependency",
      appAgent: "sample-owner",
      handler: "agent:sample-owner",
    });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    recordAppTaskTrigger(config, claim.taskId, {
      type: "app.dependency.updated",
      eventId: 42,
      data: { kind: "app", id: "earlier-review" },
    });

    observeAppTaskIntent(config, {
      intent: { ...claim.intent, outcome: "Use the revised requirements" },
      appAgent: "sample-owner",
    });
    const emitted: AgentEvent[] = [];
    bus.subscribe((event) => emitted.push(event));
    expect(() =>
      admitTaskAppDependencies({
        opts: options(f, bus),
        descriptor: {
          id: "sample",
          appDir: f.appDir,
          projectDir: f.appDir,
          agent: "sample-owner",
          app: definition(),
          reconciliationPaused: true,
          resourceStore,
        },
        claim,
        dependencies: [
          {
            id: "new-review",
            appId: "evaluation",
            input: { kind: "deep-scan", data: { reason: "stale-snapshot" } },
          },
        ],
      }),
    ).toThrow("stale");
    expect(emitted.filter((event) => event.type === "app.input.requested")).toEqual([]);
    expect(readTaskSnapshot(config).taskTriggers?.[claim.taskId]?.event).toMatchObject({ eventId: 42 });
  });

  it("accepts a recovered frozen Condition route after its task has already left the wait", async () => {
    const f = fixture();
    const bus = eventBus();
    const persistDir = join(f.root, "state");
    writeFileSync(
      join(f.appDir, "app.js"),
      `export default {
        id: "sample", version: 1, agent: "sample-owner",
        inputSchema: { type: "object", properties: {} },
        tasks: {}
      };\n`,
    );
    activateTaskResources(
      appTaskTestContext({
        appDir: f.appDir,
        agent: "sample-owner",
        maxConcurrent: 1,
        lifecycle: "paused",
      }),
      persistDir,
    );
    const registry = new AppRegistry(discoverAppDefinitions(f.projectsRoot));
    await registry.reload();
    await installAppTaskRuntimes({
      ...options(f, bus),
      persistDir,
      appRegistrySnapshot: registry.snapshot(),
    });

    expect(
      admitLoadedCanonicalAppTaskEvent({
        bus,
        appId: "sample",
        event: { type: "pipeline-run.state", data: { pipelineRunId: "42", state: "completed" } },
        intent: null,
        conditionTaskIds: ["retired-task"],
      }),
    ).toMatchObject({
      accepted: true,
      route: "direct",
      note: expect.stringContaining("already observed: retired-task"),
    });
  });

  it("preserves event time through Runtime preview so stale level observations stay blocked", async () => {
    const f = fixture();
    const requestedAt = Date.now();
    const bus = eventBus();
    const persistDir = join(f.root, "state");
    const config = loadedTaskConfig(f, persistDir);
    const intent = {
      id: "work/credential",
      parentId: "operations",
      outcome: "Wait for a fresh credential observation",
      acceptance: ["A fresh ready observation is received"],
    };
    const observed = observeAppTaskIntent(config, { intent, appAgent: "sample-owner" });
    if (observed.kind === "completed") throw new Error("expected observed task");
    const claim = claimObservedAppTask(config, {
      taskId: observed.taskId,
      appAgent: "sample-owner",
      handler: "owner:sample-owner",
    });
    if (claim.kind !== "claimed") throw new Error("expected claimed task");
    deferAppTask(config, claim, {
      disposition: "waiting",
      summary: "Waiting for credential readiness",
      conditions: [
        {
          id: "credential-ready:xhs",
          type: "credential.state",
          subject: "credential:xhs",
          expected: { field: "state", equals: "ready", timestamp: { gte: requestedAt } },
          owner: "app:credential-provider",
        },
      ],
    });
    const establishedAt = Date.parse(
      readTaskSnapshot(config).conditions?.["credential-ready:xhs"]?.status.observedAt ?? "",
    );
    expect(Number.isFinite(establishedAt)).toBeTrue();
    await installAppTaskRuntimes({
      ...options(f, bus),
      persistDir,
      appRegistrySnapshot: {
        id: "boot:condition-time",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });

    const observation = (timestamp: number): AgentEvent => ({
      type: "credential.state",
      timestamp,
      data: { credential: "xhs", state: "ready" },
    });
    expect(
      previewLoadedCanonicalAppTaskEvent({
        bus,
        appId: "sample",
        event: observation(requestedAt - 1),
      }),
    ).toEqual([]);
    expect(
      previewLoadedCanonicalAppTaskEvent({
        bus,
        appId: "sample",
        event: observation(establishedAt + 1),
      }),
    ).toEqual([intent.id]);
  });

  it.each(["event", "recovery"])("returns the exact cross-App answer after a later Task cycle through %s", async (wake) => {
    const f = fixture();
    const bus = eventBus();
    const persistDir = join(f.root, "state");
    const evaluationDir = join(f.projectsRoot, "evaluation.app");
    mkdirSync(join(evaluationDir, "tasks"), { recursive: true });
    writeFileSync(
      join(evaluationDir, "tasks", "seed.json"),
      JSON.stringify({
        root_task_id: "root",
        groups: {
          root: { id: "root", parent_id: null, state: "backlog", agent: "evaluator", children: [] },
        },
      }),
    );
    writeFileSync(
      join(f.appDir, "app.js"),
      `export default {
        id: "sample", version: 1, agent: "sample-owner",
        inputSchema: { type: "object", properties: {} },
        tasks: {}
      };\n`,
    );
    writeFileSync(
      join(evaluationDir, "app.js"),
      `export default {
        id: "evaluation", version: 1, agent: "evaluator",
        inputSchema: {
          type: "object", additionalProperties: false, required: ["kind", "data"],
          properties: {
            kind: { const: "deep-scan" },
            data: { type: "object", additionalProperties: false, required: ["reason"], properties: { reason: { type: "string" } } }
          }
        },
        task(input) {
          return {
            kind: "desired",
            intent: {
              id: "review/" + input.id,
              parentId: "root",
              outcome: "Complete independent review",
              acceptance: ["Review accepted"],
            }
          };
        },
        tasks: {}
      };\n`,
    );

    activateTaskResources(
      appTaskTestContext({
        appDir: f.appDir,
        agent: "sample-owner",
        maxConcurrent: 1,
        lifecycle: "active",
      }),
      persistDir,
    );

    const registry = new AppRegistry(discoverAppDefinitions(f.projectsRoot));
    await registry.reload();
    const evaluationSourceConfig = appTaskTestContext({
      appDir: evaluationDir,
      agent: "evaluator",
      maxConcurrent: 1,
      lifecycle: "active",
      appId: "evaluation",
    });
    const evaluationConfig = activateTaskResources(evaluationSourceConfig, persistDir, "evaluation");
    observeAppTaskIntent(evaluationConfig, {
      intent: {
        id: "review/current",
        parentId: "root",
        outcome: "Review the current facts",
        acceptance: ["The accepted human decision is applied"],
        agent: "evaluator",
      },
      appAgent: "evaluator",
    });
    const waitingTarget = claimObservedAppTask(evaluationConfig, {
      taskId: "review/current",
      appAgent: "evaluator",
      handler: "agent:evaluator",
      reason: "await-human-decision",
    });
    if (waitingTarget.kind !== "claimed") throw new Error("expected target Task claim");
    deferAppTask(evaluationConfig, waitingTarget, {
      disposition: "waiting",
      summary: "Waiting for the human decision",
      conditions: [
        {
          id: "original-decision",
          type: "session.end",
          subject: "session:original-decision",
          expected: "done",
          owner: "human:operator",
        },
      ],
    });
    const startGate = Promise.withResolvers<void>();
    await installAppTaskRuntimes({
      ...options(f, bus),
      persistDir,
      appRegistrySnapshot: registry.snapshot(),
      // Drive claims explicitly while retaining the real admission/result routes.
      startAfter: startGate.promise,
    });

    const db = getDb(persistDir);
    const dependencyEvents: Array<Record<string, unknown>> = [];
    const dependencyRequests: Array<Record<string, unknown>> = [];
    const conditionPreviews: string[][] = [];
    bus.setPersistenceSubscriber((event) => {
      const row = db
        .prepare("INSERT INTO events(event_type, data, timestamp) VALUES (?, ?, ?)")
        .run(event.type, JSON.stringify(event.data), Date.now());
      Object.defineProperty(event, EVENT_ROW_ID, { value: Number(row.lastInsertRowid), configurable: true });
    });
    bus.subscribe((event) => {
      if (event.type === "app.input.requested") {
        dependencyRequests.push(event as unknown as Record<string, unknown>);
      }
      if (event.type === "app.dependency.updated" && event.data.kind === "app") {
        dependencyEvents.push(event as unknown as Record<string, unknown>);
      }
    });
    let attachedDependencyTaskId: string | undefined;
    let attachedDependencyTaskCount = 0;
    const inbox = await startAppInboxRuntime({
      registry,
      db,
      bus,
      attachTask: (input) => {
        const taskId = input.attachment.kind === "existing" ? input.attachment.taskId : input.attachment.intent.id;
        const result = attachLoadedAppTask({ ...input, bus });
        attachedDependencyTaskId ??= taskId;
        attachedDependencyTaskCount += 1;
        return result;
      },
      readDependency: createAppTaskCapability({ bus }).readDependency,
      previewTaskEvent: ({ appId, event, targetedTaskId }) => {
        const taskIds = previewLoadedCanonicalAppTaskEvent({ bus, appId, event, targetedTaskId });
        if (event.type === "app.dependency.updated") conditionPreviews.push(taskIds);
        return taskIds;
      },
      previewTaskEventRoutes: ({ event }) => {
        const routes = previewLoadedCanonicalAppTaskEventRoutes({ bus, event });
        if (event.type === "app.dependency.updated") {
          conditionPreviews.push(routes.flatMap((route) => route.taskIds));
        }
        return routes;
      },
      admitTaskEvent: ({ appId, event, intent, targetedTaskId, conditionTaskIds }) =>
        admitLoadedCanonicalAppTaskEvent({ bus, appId, event, intent, targetedTaskId, conditionTaskIds }),
      scanIntervalMs: 10_000,
    });

    try {
      const sampleStore = AppTaskResourceStore.activeFromDb(getDb(persistDir), "sample");
      if (!sampleStore) throw new Error("expected sample resource authority");
      const config = appTaskContext({
        appDir: f.appDir,
        projectDir: f.appDir,
        agent: "sample-owner",
        maxConcurrent: 1,
        resourceStore: sampleStore,
      });
      observeAppTaskIntent(config, {
        intent: {
          id: "work/cross-app-roundtrip",
          parentId: "operations",
          outcome: "Use one independent review",
          acceptance: ["The review result is considered"],
          agent: "sample-owner",
        },
        appAgent: "sample-owner",
      });
      const initial = claimObservedAppTask(config, {
        taskId: "work/cross-app-roundtrip",
        appAgent: "sample-owner",
        handler: "agent:sample-owner",
        reason: "test",
      });
      if (initial.kind !== "claimed") throw new Error("expected initial claim");
      const descriptor = {
        id: "sample",
        appDir: f.appDir,
        projectDir: f.appDir,
        agent: "sample-owner",
        app: definition(),
        reconciliationPaused: false,
        resourceStore: sampleStore,
      };
      const conditions = admitTaskAppDependencies({
        opts: { ...options(f, bus), persistDir },
        descriptor,
        claim: initial,
        dependencies: [
          {
            id: "review",
            appId: "evaluation",
            taskId: "review/current",
            input: { kind: "deep-scan", data: { reason: "parent-needs-review" } },
          },
        ],
      });
      expect(
        deferAppTask(config, initial, {
          disposition: "waiting",
          continue: true,
          summary: "Waiting for the independent review",
          conditions,
        }).status,
      ).toBe("applied");

      const requestId = conditions[0]!.subject.slice("id:".length);
      const attachmentDeadline = performance.now() + 5_000;
      while (!attachedDependencyTaskId && performance.now() < attachmentDeadline) await Bun.sleep(5);
      if (!attachedDependencyTaskId) throw new Error("expected child App request to attach to a Task");
      expect(attachedDependencyTaskId).toBe("review/current");
      expect(readTaskSnapshot(evaluationConfig).taskTriggers?.["review/current"]?.event).toMatchObject({
        type: "app.task.requested",
        data: {
          taskId: "review/current",
          request: {
            input: { kind: "deep-scan", data: { reason: "parent-needs-review" } },
          },
        },
      });
      expect(
        Object.keys(readTaskSnapshot(evaluationConfig).resources ?? {}).filter((id) => id.startsWith("review/")),
      ).toEqual(["review/current"]);
      createAppInboxItem(getDb(persistDir), {
        id: requestId,
        appId: "evaluation",
        targetTaskId: "review/current",
        source: { kind: "app", id: "sample" },
        input: { kind: "deep-scan", data: { reason: "parent-needs-review" } },
      });

      // Explicit continuation releases the parent claim and allows useful work
      // before the child answers, without an invented event or another Task.
      expect(config.resourceStore.readTask(initial.taskId)?.status).toMatchObject({ phase: "pending", conditionIds: [conditions[0]!.id] });
      expect(readTaskSnapshot(config).taskTriggers?.[initial.taskId]).toBeUndefined();
      const checkpointReview = claimObservedAppTask(config, {
        taskId: initial.taskId,
        appAgent: "sample-owner",
        handler: "agent:sample-owner",
        reason: "checkpoint-review",
      });
      if (checkpointReview.kind !== "claimed") throw new Error("expected checkpoint review claim");
      const reused = admitTaskAppDependencies({
        opts: { ...options(f, bus), persistDir },
        descriptor,
        claim: checkpointReview,
        existingConditions: conditions,
        dependencies: [
          {
            id: requestId,
            appId: "evaluation",
            taskId: "review/current",
            input: { kind: "deep-scan", data: { reason: "parent-needs-review" } },
          },
        ],
      });
      expect(reused).toEqual(conditions);
      expect(
        deferAppTask(config, checkpointReview, {
          disposition: "waiting",
          summary: "The original independent review remains in progress",
          conditions: reused,
        }).status,
      ).toBe("applied");
      expect(readTaskSnapshot(config).resources?.[initial.taskId]?.status.conditionIds).toEqual([conditions[0]!.id]);
      await Bun.sleep(10);
      expect(dependencyRequests).toHaveLength(1);
      expect(attachedDependencyTaskCount).toBe(1);

      expect(
        recordAppTaskTrigger(config, initial.taskId, {
          type: "message.created",
          data: { message: "Add one distinct second review" },
        }),
      ).toEqual({ kind: "recorded" });
      const expandedReview = claimObservedAppTask(config, {
        taskId: initial.taskId,
        appAgent: "sample-owner",
        handler: "agent:sample-owner",
        reason: "second-review-requested",
      });
      if (expandedReview.kind !== "claimed") throw new Error("expected expanded review claim");
      const expanded = admitTaskAppDependencies({
        opts: { ...options(f, bus), persistDir },
        descriptor,
        claim: expandedReview,
        existingConditions: conditions,
        dependencies: [
          {
            id: requestId,
            appId: "evaluation",
            taskId: "review/current",
            input: { kind: "deep-scan", data: { reason: "parent-needs-review" } },
          },
          {
            id: "second-independent-review",
            appId: "evaluation",
            input: { kind: "deep-scan", data: { reason: "a-distinct-review" } },
          },
        ],
      });
      expect(expanded[0]).toEqual(conditions[0]);
      expect(expanded[1]?.subject).not.toBe(conditions[0]?.subject);
      expect(
        deferAppTask(config, expandedReview, {
          disposition: "waiting",
          summary: "Waiting for both independent reviews",
          conditions: expanded,
        }).status,
      ).toBe("applied");
      const secondAttachmentDeadline = performance.now() + 5_000;
      while (attachedDependencyTaskCount < 2 && performance.now() < secondAttachmentDeadline) await Bun.sleep(5);
      expect(dependencyRequests).toHaveLength(2);
      expect(attachedDependencyTaskCount).toBe(2);

      const firstDependencyReadyDeadline = performance.now() + 5_000;
      while (!inbox.host.get(requestId)?.waitingOn && performance.now() < firstDependencyReadyDeadline) await Bun.sleep(5);
      expect(inbox.host.get(requestId)).toMatchObject({
        status: "handling",
        waitingOn: { kind: "task", id: attachedDependencyTaskId },
      });

      // A repeated wait is visible to readers, but is not a caller answer.
      // Duplicate notifications and removed legacy hints cannot start reviews.
      const waitingCaller = config.resourceStore.readTask(initial.taskId);
      for (let repeat = 0; repeat < 2; repeat++) {
        bus.emit({
          type: "project.task.reconciled",
          source: "test:evaluation-task",
          owner: "app:evaluation",
          data: {
            project: "evaluation",
            taskId: attachedDependencyTaskId,
            attemptId: waitingTarget.attemptId,
            disposition: "waiting",
          },
        });
        bus.emit({
          type: "app.dependency.updated",
          source: "test:legacy-task",
          owner: "app:evaluation",
          data: { kind: "task", id: attachedDependencyTaskId, appId: "evaluation" },
        } as unknown as AgentEvent);
      }
      await inbox.host.refreshTaskResults("evaluation", attachedDependencyTaskId);
      expect(config.resourceStore.readTask(initial.taskId)).toEqual(waitingCaller);
      expect(readTaskSnapshot(config).taskTriggers?.[initial.taskId]).toBeUndefined();
      expect(inbox.host.get(requestId)?.status).toBe("handling");
      expect(dependencyEvents).toHaveLength(0);

      const resumedTarget = claimObservedAppTask(evaluationConfig, {
        taskId: attachedDependencyTaskId,
        appAgent: "evaluator",
        handler: "agent:evaluator",
        reason: "typed-human-feedback",
      });
      if (resumedTarget.kind !== "claimed") throw new Error(`expected resumed target claim, got ${resumedTarget.kind}`);
      expect(resumedTarget.events).toHaveLength(1);
      expect(resumedTarget.events[0]?.event).toMatchObject({
        type: "app.task.requested",
        data: {
          request: { input: { kind: "deep-scan", data: { reason: "parent-needs-review" } } },
        },
      });
      completeAppTask(evaluationConfig, resumedTarget, {
        summary: "Independent review completed",
        response: "The dependency result is ready for the parent.",
        result: { disposition: "accepted", score: 0.92 },
        facts: ["review:accepted"],
      });
      // The original caller has not read its answer yet. Reuse the same Task
      // and prove that neither its latest result nor its retained wait replaces it.
      admitTaskInput(evaluationConfig, {
        appId: "evaluation", attachment: { kind: "existing", taskId: attachedDependencyTaskId },
        idempotencyKey: "task:later-input",
        inputContext: { id: "later-input", source: { kind: "app", id: "another-caller" },
          input: { kind: "deep-scan", data: { reason: "a later independent question" } } },
      });
      const later = claimObservedAppTask(evaluationConfig, { taskId: attachedDependencyTaskId,
        appAgent: "evaluator", handler: "agent:evaluator" });
      if (later.kind !== "claimed") throw new Error("Expected later input claim");
      completeAppTask(evaluationConfig, later, { summary: "Later result", result: { score: 0.1 }, facts: ["later:0.1"] });
      expect(readLoadedAppTaskView({ bus, appDir: evaluationDir, taskId: attachedDependencyTaskId })).toMatchObject({
        status: "waiting", result: { score: 0.1 },
      });
      if (wake === "event") {
        bus.emit({
          type: "project.task.reconciled",
          source: "test:evaluation-task",
          owner: "app:evaluation",
          data: { project: "evaluation", taskId: attachedDependencyTaskId, attemptId: resumedTarget.attemptId },
        });
      } else {
        await inbox.host.recoverTaskResults();
        inbox.scanNow();
      }
      const deadline = performance.now() + 5_000;
      while (!readTaskSnapshot(config).taskTriggers?.[initial.taskId] && performance.now() < deadline) {
        await Bun.sleep(5);
      }
      expect(dependencyEvents).toHaveLength(1);
      expect(conditionPreviews).toContainEqual([initial.taskId]);
      expect(inbox.host.get(requestId)).toMatchObject({
        status: "done",
        result: {
          summary: "Independent review completed",
          response: "The dependency result is ready for the parent.",
          result: { disposition: "accepted", score: 0.92 },
          facts: ["review:accepted"],
        },
      });

      const resumed = claimObservedAppTask(config, {
        taskId: initial.taskId,
        appAgent: "sample-owner",
        handler: "agent:sample-owner",
        reason: "dependency-completed",
      });
      if (resumed.kind !== "claimed") throw new Error(`expected resumed claim, got ${resumed.kind}`);
      expect(resumed.events).toHaveLength(1);
      expect(resumed.events[0]?.event).toMatchObject({
        type: "app.dependency.updated",
        data: {
          kind: "app",
          id: requestId,
          status: "done",
          summary: "Independent review completed",
          response: "The dependency result is ready for the parent.",
          result: { disposition: "accepted", score: 0.92 },
          facts: ["review:accepted"],
        },
      });
    } finally {
      inbox.close();
      const drained = closeInstalledAppTaskRuntimes(bus);
      startGate.resolve();
      await drained;
      // The runtime and inbox share the Host connection; fixture cleanup owns it.
    }
  });

  it.each([true, false])("handles the same App text request with a caller Condition: %s", async (waitForAnswer) => {
    const f = fixture();
    const persistDir = join(f.root, "state");
    let bus = eventBus();
    let host: AppInboxHost;
    let receiverReady = false;
    let mappings = 0;
    let callerAttempts = 0;
    const request = { id: "review", appId: "sample", input: { kind: "message", data: { text: "Review this design" } } };
    const app = defineApp({
      ...definition(),
      conversation: { mode: "task", inputKinds: ["message"] },
      inputSchema: Type.Object({ kind: Type.Literal("message"), data: Type.Object({ text: Type.String() }) }),
      task: ({ input }) => {
        mappings++;
        expect(input).toEqual(request.input);
        return {
          kind: "desired",
          intent: {
            id: "work/receiver",
            parentId: "operations",
            outcome: "Review this design",
            acceptance: ["Return the reviewed result"],
            executor: "worker",
          },
        };
      },
    });
    const runtimeOptions = () => ({
      ...options(f, bus),
      installControllers: false,
      appRegistrySnapshot: { id: "caller-condition", generation: 1, entries: [{ appDir: f.appDir, definition: app }] },
      executors: {
        worker: (async (attempt) => {
          if (attempt.task.id === "work/receiver")
            return receiverReady
              ? {
                  state: "converged",
                  summary: "Reviewed",
                  facts: ["design:reviewed"],
                  result: { verdict: "accepted" },
                  inputKeys: attempt.task.currentObligations?.available
                    ? attempt.task.currentObligations.inputWaits.items.map(({ key }) => key)
                    : [],
                }
              : {
                  state: "waiting",
                  summary: "Review started",
                  report: true,
                  facts: ["design:opened"],
                  reviewAt: Date.now() + 300_000,
                };
          callerAttempts++;
          if (
            attempt.events.items.some(
              ({ event }) => event.type === "app.dependency.updated" && event.data.status === "done",
            )
          )
            return { state: "converged", summary: "Used the review", facts: ["design:reviewed"] };
          return waitForAnswer
            ? {
                state: "waiting",
                summary: "Need the review result",
                facts: [],
                requests: [request],
                conditions: [{ requestId: request.id }],
              }
            : { state: "converged", summary: "Sent for independent handling", facts: [], requests: [request] };
        }) satisfies TaskExecutor,
      },
    });
    const install = async () => {
      await installCoreTaskRuntimes(runtimeOptions());
      host = new AppInboxHost({
        db: getDb(persistDir),
        apps: [app],
        attachTask: (input) => admitTaskInput(loadedTaskConfig(f), input),
        admitConversation: () => {
          throw new Error("App work entered human Conversation");
        },
        readDependency: (input) => createAppTaskCapability({ bus }).readDependency({ ...input, appDir: f.appDir }),
        onRequestUpdated: () => {
          throw new Error("Lost notification; recover the exact saved result");
        },
      });
      bus.subscribe((event) => {
        if (event.type !== "app.input.requested") return;
        const received = host.admit({
          id: String(event.data.requestId),
          appId: "sample",
          source: { kind: "app", id: "sample" },
          input: event.data.input as typeof request.input,
          idempotencyKey: String(event.data.idempotencyKey),
        });
        host.recoverAdmission(received.item.id);
        return { accepted: true, by: "fixture", route: "direct" };
      });
    };
    const run = (taskId: string) =>
      reconcileLoadedAppTaskOnce({
        bus,
        appId: "sample",
        taskId,
        dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
      });
    await install();
    let config = loadedTaskConfig(f);
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: {
        id: "work/caller",
        parentId: "operations",
        executor: "worker",
        outcome: "Arrange review",
        acceptance: ["Respect caller's result decision"],
      },
    });
    try {
      await run("work/caller");
      const saved = listAppInboxItems(getDb(persistDir))[0]!;
      expect(saved.input).toEqual(request.input);
      expect(saved.waitingOn).toEqual({ kind: "task", id: "work/receiver" });
      expect(config.resourceStore.readTask("work/caller")?.status.conditionIds ?? []).toEqual(
        waitForAnswer ? [`app-request:${saved.id}`] : [],
      );
      await run("work/receiver");
      await host.refreshTaskResults("sample", "work/receiver");
      expect(host.get(saved.id)?.status).toBe("handling");
      expect(host.get(saved.id)?.result).toBeUndefined();
      expect(config.resourceStore.readTask("work/caller")?.status.phase).toBe(waitForAnswer ? "waiting" : "converged");
      host.close();
      await closeInstalledAppTaskRuntimes(bus);
      closeDb(persistDir);
      bus = eventBus();
      await install();
      config = loadedTaskConfig(f);
      await host.recoverAdmissions();
      receiverReady = true;
      recordAppTaskTrigger(config, "work/receiver", { type: "review.ready", data: {} });
      await run("work/receiver");
      await host.refreshTaskResults("sample", "work/receiver");
      expect(host.get(saved.id)).toMatchObject({ status: "done", result: { result: { verdict: "accepted" } } });
      await recoverInstalledAppTasks(bus);
      expect(callerAttempts).toBe(1);
      if (!waitForAnswer) {
        expect(config.resourceStore.readTaskForView("work/caller")?.phase).toBe("converged");
        recordAppTaskTrigger(config, "work/caller", { type: "caller.review", data: {} });
      }
      await run("work/caller");
      expect(callerAttempts).toBe(2);
      expect(config.resourceStore.readTask("work/caller")?.status.phase).toBe("converged");
      expect(listAppInboxItems(getDb(persistDir))).toHaveLength(1);
      expect(mappings).toBe(1);
    } finally {
      host!.close();
    }
  });

  it.each(["attempt", "tool", "fast-result", "interrupted"] as const)(
    "delivers work during an active attempt through %s and retains its exact result",
    async (route) => {
      const f = fixture();
      const bus = eventBus();
      const persistDir = join(f.root, "state");
      let host: AppInboxHost;
      let callerAttempts = 0;
      let receiverAttempts = 0;
      let callerAttempt: TaskAttempt | undefined;
      const request = {
        id: "review",
        appId: "sample",
        input: { kind: "message", data: { text: "Review the change" } },
      };
      const app = defineApp({
        ...definition(),
        inputSchema: Type.Object({ kind: Type.Literal("message"), data: Type.Object({ text: Type.String() }) }),
        task: ({ input }) => ({
          kind: "desired",
          intent: {
            id: "work/reviewer",
            parentId: "operations",
            outcome: String(input.data.text),
            acceptance: ["Return the reviewed result"],
            executor: "worker",
          },
        }),
      });
      const run = (taskId: string) =>
        reconcileLoadedAppTaskOnce({
          bus,
          appId: "sample",
          taskId,
          dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
        });
      await installCoreTaskRuntimes({
        ...options(f, bus),
        installControllers: false,
        appRegistrySnapshot: { id: "live-actions", generation: 1, entries: [{ appDir: f.appDir, definition: app }] },
        executors: {
          worker: (async (attempt) => {
            if (attempt.task.id === "work/reviewer") {
              receiverAttempts++;
              // The receiving App selected this Task; the Host supplied its configured executor.
              expect(attempt.task.outcome).toBe("Review the change");
              return {
                state: "converged",
                summary: "Reviewed",
                facts: ["review:accepted"],
                result: { verdict: "accepted" },
              };
            }
            callerAttempts++;
            if (route === "interrupted" && callerAttempts === 2) {
              await attempt.apply({ requests: [request], conditions: [{ requestId: "review" }] });
              expect(listAppInboxItems(getDb(persistDir))).toHaveLength(1);
              return { state: "waiting", summary: "Recovered the admitted review", facts: [] };
            }
            if (callerAttempts > 1)
              return {
                state: "converged",
                summary: "Used the review and test results",
                facts: ["review:accepted", "tests:passed"],
              };
            callerAttempt = attempt;
            const changes = { requests: [request], conditions: [{ requestId: "review" }] };
            const receipt = await attempt.apply(changes);
            const replay = await attempt.apply(changes);
            expect(replay).toEqual(receipt);
            expect(listAppInboxItems(getDb(persistDir))).toHaveLength(1);
            expect(loadedTaskConfig(f).resourceStore.readTask(attempt.task.id)?.status).toMatchObject({
              phase: "running",
              currentAttemptId: attempt.attemptId,
              conditionIds: receipt.conditionIds,
            });
            expect(host.get(receipt.requests[0]!.requestId)?.waitingOn).toEqual({ kind: "task", id: "work/reviewer" });
            await expect(
              attempt.apply({
                requests: [{ ...request, input: { kind: "message", data: { text: "Different work" } } }],
              }),
            ).rejects.toThrow("already admitted with different input");
            // A bad batch cannot leak its otherwise valid new request before rejection.
            await expect(
              attempt.apply({
                requests: [{ ...request, id: "invalid-batch" }],
                conditions: [{ requestId: "unknown" }],
              }),
            ).rejects.toThrow("undeclared request");
            expect(listAppInboxItems(getDb(persistDir))).toHaveLength(1);
            const alias = await attempt.apply({ requests: [{ ...request, id: "review-again" }] });
            expect(alias.requests[0]?.requestId).toBe(receipt.requests[0]?.requestId);
            expect((await attempt.apply({ conditions: [{ requestId: "review-again" }] })).conditionIds).toEqual(
              receipt.conditionIds,
            );
            // The caller remains active and can do independent work after submitting review.
            writeFileSync(join(attempt.cwd, "checks.txt"), "Independent tests passed");
            expect(readFileSync(join(attempt.cwd, "checks.txt"), "utf8")).toBe("Independent tests passed");
            if (route === "fast-result") {
              await run("work/reviewer");
              await host.refreshTaskResults("sample", "work/reviewer");
              await recoverInstalledAppTasks(bus);
              expect(host.get(receipt.requests[0]!.requestId)?.status).toBe("done");
            }
            if (route === "interrupted") throw new Error("Execution interrupted after durable actions");
            return {
              state: "waiting",
              summary: "Tests passed; review is retained",
              facts: ["tests:passed"],
              // Final replay and a reference to an earlier action use the identical admission path.
              ...(route === "attempt" ? changes : { conditions: [{ requestId: "review" }] }),
            };
          }) satisfies TaskExecutor,
        },
      });
      const config = loadedTaskConfig(f);
      host = new AppInboxHost({
        db: getDb(persistDir),
        apps: [app],
        attachTask: (input) => admitTaskInput(config, input),
        readDependency: (input) => createAppTaskCapability({ bus }).readDependency({ ...input, appDir: f.appDir }),
        onRequestUpdated: () => {
          throw new Error("Notification lost; recover from saved result");
        },
      });
      bus.subscribe((event) => {
        if (event.type !== "app.input.requested") return;
        const saved = config.resourceStore.readTask("work/caller")!;
        // Condition is durable before receiver delivery, including a synchronous fast receiver.
        expect(saved.status.conditionIds).toContain(`app-request:${event.data.requestId}`);
        const received = host.admit({
          id: String(event.data.requestId),
          appId: "sample",
          source: { kind: "app", id: "sample" },
          input: event.data.input as typeof request.input,
          idempotencyKey: String(event.data.idempotencyKey),
        });
        host.recoverAdmission(received.item.id);
        return { accepted: true, by: "fixture", route: "direct" };
      });
      observeAppTaskIntent(config, {
        appAgent: "sample-owner",
        intent: {
          id: "work/caller",
          parentId: "operations",
          executor: "worker",
          outcome: "Review and test",
          acceptance: ["Use both results"],
        },
      });
      try {
        await run("work/caller");
        await expect(callerAttempt!.apply({})).rejects.toThrow("closed");
        if (route === "interrupted") {
          setSystemTime(config.resourceStore.readTask("work/caller")!.status.executionRetryAt! + 1);
          await run("work/caller");
        }
        if (route !== "fast-result") {
          expect(config.resourceStore.readTask("work/caller")?.status.phase).toBe("waiting");
          await run("work/reviewer");
          await host.refreshTaskResults("sample", "work/reviewer");
          await recoverInstalledAppTasks(bus);
        }
        await run("work/caller");
        expect(config.resourceStore.readTask("work/caller")?.status.phase).toBe("converged");
        expect(callerAttempts).toBe(route === "interrupted" ? 3 : 2);
        expect(receiverAttempts).toBe(1);
        expect(listAppInboxItems(getDb(persistDir))).toHaveLength(1);
      } finally {
        host.close();
      }
    },
  );

  it("reuses a live action receipt when final settlement repeats an already retired Condition", async () => {
    const f = fixture();
    const bus = eventBus();
    const action = {
      kind: "retire-condition" as const,
      conditionId: "review",
      expectedConditionGeneration: 1,
      reason: "Owner no longer requires this independent observation",
    };
    await installCoreTaskRuntimes({
      ...options(f, bus),
      installControllers: false,
      executors: {
        worker: async (attempt) => {
          await attempt.apply({
            conditions: [
              {
                id: "review",
                type: "review.done",
                subject: "review:change",
                expected: true,
                owner: "human",
              },
            ],
          });
          const first = await attempt.apply({ actions: [action], facts: ["scope:reviewed"] });
          expect(first.actionsApplied).toHaveLength(1);
          expect(await attempt.apply({ actions: [action], facts: ["scope:confirmed"] })).toEqual(first);
          expect(loadedTaskConfig(f).resourceStore.readTask(attempt.task.id)?.status).toMatchObject({
            phase: "running",
            currentAttemptId: attempt.attemptId,
          });
          return {
            state: "converged",
            summary: "Requested work is fulfilled",
            facts: ["scope:verified"],
            actions: [action],
          };
        },
      },
      appRegistrySnapshot: {
        id: "action-replay",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
    const config = loadedTaskConfig(f);
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: {
        id: "work/actions",
        parentId: "operations",
        outcome: "Use one action path",
        acceptance: ["Exact retirement is applied once"],
        executor: "worker",
      },
    });
    await reconcileLoadedAppTaskOnce({
      bus,
      appId: "sample",
      taskId: "work/actions",
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
    });
    expect(config.resourceStore.readTask("work/actions")?.status.phase).toBe("converged");
    expect(config.resourceStore.readTask("work/actions")?.status.conditionIds ?? []).toEqual([]);
  });

  it("rejects a replayed retirement combined with redeclaring the same Condition", async () => {
    const f = fixture();
    const bus = eventBus();
    let assertionFailure: unknown;
    const condition = {
      id: "review",
      type: "review.done",
      subject: "review:change",
      expected: true,
      owner: "human",
    };
    const action = {
      kind: "retire-condition" as const,
      conditionId: condition.id,
      expectedConditionGeneration: 1,
      reason: "Owner no longer requires this independent observation",
    };
    await installCoreTaskRuntimes({
      ...options(f, bus),
      installControllers: false,
      executors: {
        worker: async (attempt) => {
          try {
            await attempt.apply({ conditions: [condition] });
            await attempt.apply({ actions: [action], facts: ["scope:reviewed"] });
            expect(loadedTaskConfig(f).resourceStore.readTask(attempt.task.id)?.status.conditionIds ?? []).toEqual([]);

            await expect(
              attempt.apply({
                conditions: [condition],
                actions: [action],
                facts: ["scope:confirmed"],
              }),
            ).rejects.toThrow("cannot retire and redeclare the same Condition");
            expect(loadedTaskConfig(f).resourceStore.readTask(attempt.task.id)?.status.conditionIds ?? []).toEqual([]);
            return { state: "converged", summary: "Retirement remained authoritative", facts: ["scope:verified"] };
          } catch (error) {
            assertionFailure = error;
            throw error;
          }
        },
      },
      appRegistrySnapshot: {
        id: "action-replay-conflict",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
    const config = loadedTaskConfig(f);
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: {
        id: "work/action-conflict",
        parentId: "operations",
        outcome: "Keep retirement atomic",
        acceptance: ["A replay cannot recreate its retired Condition"],
        executor: "worker",
      },
    });
    await reconcileLoadedAppTaskOnce({
      bus,
      appId: "sample",
      taskId: "work/action-conflict",
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
    });
    if (assertionFailure) throw assertionFailure;
    expect(config.resourceStore.readTask("work/action-conflict")?.status.phase).toBe("converged");
    expect(config.resourceStore.readTask("work/action-conflict")?.status.conditionIds ?? []).toEqual([]);
  });

  it.each([false, true])(
    "preserves a customized saved request Condition when applying a reference only (satisfied: %s)",
    async (satisfied) => {
    const f = fixture();
    const bus = eventBus();
    bus.subscribeDurableRoute((event) => {
      if (event.type !== "app.dependency.updated") return;
      const conditionTaskIds = previewLoadedCanonicalAppTaskEvent({ bus, appId: "sample", event });
      if (conditionTaskIds.length === 0) return;
      trackAppTaskConditionEventForTasks(loadedTaskConfig(f), event, conditionTaskIds);
      return { accepted: true, by: "fixture-condition-observer", route: "direct" };
    });
    let assertionFailure: unknown;
    let workerCalls = 0;
    const request = {
      id: "review",
      appId: "sample",
      input: { kind: "message", data: { text: "Review the change" } },
    };
    const app = defineApp({
      ...definition(),
      inputSchema: Type.Object({ kind: Type.Literal("message"), data: Type.Object({ text: Type.String() }) }),
      task: ({ input }) => ({
        kind: "desired",
        intent: {
          id: "work/reviewer",
          parentId: "operations",
          outcome: String(input.data.text),
          acceptance: ["Return the reviewed result"],
          executor: "worker",
        },
      }),
    });
    await installCoreTaskRuntimes({
      ...options(f, bus),
      installControllers: false,
      executors: {
        worker: async (attempt) => {
          try {
            workerCalls++;
            if (satisfied && workerCalls === 2) {
              expect(attempt.events.items.some(({ event }) =>
                event.type === "app.dependency.updated" && event.data.status === "done"),
              ).toBe(true);
              return { state: "converged", summary: "Observed completed review", facts: ["review:complete"] };
            }
            const receipt = await attempt.apply({ requests: [request] });
            const requestId = receipt.requests[0]!.requestId;
            const condition = {
              id: `app-request:${requestId}`,
              type: "app.dependency.updated",
              subject: `id:${requestId}`,
              expected: { field: "status", equals: "done" },
              requestedAction: "Review the exact submitted change",
              owner: "app:sample",
            };
            await attempt.apply({ conditions: [condition] });
            if (satisfied) {
              const observed = bus.emit({
                type: "app.dependency.updated",
                source: "fixture",
                owner: "app:sample",
                data: { id: requestId, status: "done" },
              });
              expect(observed[EVENT_DELIVERY_RESULT]?.accepted).toBe(true);
            }
            const before = loadedTaskConfig(f).resourceStore.readTaskConditions(attempt.task.id)
              .find(({ metadata }) => metadata.id === condition.id)!;
            expect(before.status.state).toBe(satisfied ? "true" : "unknown");

            expect((await attempt.apply({ conditions: [{ requestId: request.id }] })).conditionIds).toEqual([
              condition.id,
            ]);
            const after = loadedTaskConfig(f).resourceStore.readTaskConditions(attempt.task.id)
              .find(({ metadata }) => metadata.id === condition.id)!;
            expect(after.spec).toEqual(before.spec);
            expect(after.metadata.generation).toBe(before.metadata.generation);
            expect(after.status.observedGeneration).toBe(before.status.observedGeneration);
            expect(after).toEqual(before);
            return { state: "converged", summary: "Saved request wait was preserved", facts: ["review:requested"] };
          } catch (error) {
            assertionFailure = error;
            throw error;
          }
        },
      },
      appRegistrySnapshot: {
        id: "custom-request-condition",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: app }],
      },
    });
    const config = loadedTaskConfig(f);
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: {
        id: "work/custom-condition",
        parentId: "operations",
        outcome: "Request review with a customized wait",
        acceptance: ["Reference replay preserves the saved specification"],
        executor: "worker",
      },
    });
    await reconcileLoadedAppTaskOnce({
      bus,
      appId: "sample",
      taskId: "work/custom-condition",
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
    });
    if (assertionFailure) throw assertionFailure;
    expect(readAcceptedRuntimeAttempt(config, "work/custom-condition")?.acceptedResult?.state).toBe("converged");
    expect(config.resourceStore.readTask("work/custom-condition")?.status).toMatchObject({
      phase: satisfied ? "pending" : "waiting",
      conditionIds: satisfied ? [] : [expect.stringContaining("app-request:")],
    });
    if (satisfied) {
      await reconcileLoadedAppTaskOnce({
        bus,
        appId: "sample",
        taskId: "work/custom-condition",
        dispatch: { enqueuedAt: 3, startedAt: 4, readyWaitMs: 1, lane: "normal" },
      });
      expect(workerCalls).toBe(2);
      expect(readAcceptedRuntimeAttempt(config, "work/custom-condition")?.acceptedResult?.state).toBe("converged");
      expect(config.resourceStore.readTask("work/custom-condition")?.status.phase).toBe("converged");
    }
    },
  );

  it.each([
    { completedFirst: false, secondSample: 2 },
    { completedFirst: true, secondSample: 1 },
  ])("adds distinct work across restart (completed first: $completedFirst)", async ({ completedFirst, secondSample }) => {
    const f = fixture();
    const bus = eventBus();
    const persistDir = join(f.root, "state");
    const taskId = "work/two-reviews";
    const admissions: string[] = [];
    bus.subscribe((event) => {
      if (event.type !== "app.input.requested") return;
      const data = event.data;
      createAppInboxItem(getDb(persistDir), {
        id: String(data.requestId), appId: "sample", source: { kind: "app", id: "sample" },
        input: data.input as { kind: string; data: unknown }, idempotencyKey: String(data.idempotencyKey),
      });
      admissions.push(String(data.requestId));
      return { accepted: true, by: "fixture-input-admission", route: "direct" };
    });
    let calls = 0;
    const install = () => installCoreTaskRuntimes({
      ...options(f, bus), installControllers: false,
      executors: { worker: async () => {
        calls++;
        return { state: "waiting", summary: "Review in progress", facts: [],
          requests: calls <= 2 ? [{ id: `review-${calls}`, appId: "sample",
            input: { kind: "review", data: { sample: calls === 1 ? 1 : secondSample } } }] : [],
          conditions: calls <= 2 ? [{ requestId: `review-${calls}`, progress: "immediate" }] : [] };
      } },
      appRegistrySnapshot: { id: "additive-work", generation: 1, entries: [{ appDir: f.appDir,
        definition: { ...definition(), task: () => ({ kind: "existing", taskId: "review" }) } }] },
    }, { deferRecovery: true });
    await install();
    let config = loadedTaskConfig(f);
    observeAppTaskIntent(config, { appAgent: "sample-owner", intent: {
      id: taskId, parentId: "operations", outcome: "Obtain the requested independent reviews",
      acceptance: ["Both observations considered"], executor: "worker",
    } });
    const run = () => reconcileLoadedAppTaskOnce({ bus, appId: "sample", taskId,
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" } });
    await run();
    const firstWait = config.resourceStore.readTask(taskId)!.status.conditionIds![0]!;
    const firstRequestId = admissions[0]!;
    expect(firstWait).toBe(`app-request:${firstRequestId}`);
    if (completedFirst) {
      const firstClaim = claimAppInboxItem(getDb(persistDir), firstRequestId, "fixture", 1_000, Date.now());
      if (!firstClaim) throw new Error("expected first review claim");
      expect(completeAppInboxClaim(getDb(persistDir), firstClaim, { summary: "First review complete" })).toBe(true);
      trackAppTaskConditionEventForTasks(config, {
        type: "app.dependency.updated", source: "fixture", data: { id: firstRequestId, status: "done" },
      }, [taskId]);
      expect(config.resourceStore.readTaskConditions(taskId).find(({ metadata }) => metadata.id === firstWait)?.status.state)
        .toBe("true");
    }
    await closeInstalledAppTaskRuntimes(bus);
    closeDb(persistDir);
    await install();
    config = loadedTaskConfig(f);
    recordAppTaskTrigger(config, taskId, { type: "sample.work", data: { message: "Also review the second sample" } });
    await run();
    expect(calls).toBe(2);
    expect(admissions).toHaveLength(2);
    expect(config.resourceStore.readTask(taskId)?.status).toMatchObject({
      phase: "waiting",
      conditionIds: completedFirst ? [`app-request:${admissions[1]}`] : [firstWait, `app-request:${admissions[1]}`],
    });
    recordAppTaskTrigger(config, taskId, { type: "sample.work", data: { message: "Keep both reviews" } });
    await run();
    expect(calls).toBe(3);
    expect(admissions).toHaveLength(2);
    expect(config.resourceStore.readTask(taskId)?.status.conditionIds).toEqual(
      completedFirst ? [`app-request:${admissions[1]}`] : [firstWait, `app-request:${admissions[1]}`],
    );
    expect(listAppInboxItems(getDb(persistDir), { appId: "sample" }).map((item) => item.input.data))
      .toEqual(expect.arrayContaining([{ sample: 1 }, { sample: secondSample }]));
  });

  it("returns a pre-Task admission blocker through the installed caller route for actual consideration", async () => {
    const f = fixture();
    const bus = eventBus();
    const persistDir = join(f.root, "state");
    const writer = new DbWriter(persistDir);
    bus.setPersistenceSubscriber(writer.handler);
    bus.setDeliveryRecorder(writer.recordDelivery);
    const targetDir = join(f.projectsRoot, "target.app");
    mkdirSync(targetDir, { recursive: true });
    let callerAttempts = 0;
    let considered: Record<string, unknown> | undefined;
    const caller = defineApp({ ...definition(), tasks: {} });
    const target = defineApp({
      id: "target", version: 1, agent: "target-owner",
      inputSchema: Type.Object({ kind: Type.Literal("review"), data: Type.Object({}) }),
      tasks: {},
      task: () => { throw new Error("target mapping temporarily unavailable"); },
    });
    const entries = [
      { appDir: f.appDir, definition: caller },
      { appDir: targetDir, definition: target },
    ];
    const registry = new AppRegistry(async () => entries);
    await registry.reload();
    await installCoreTaskRuntimes({
      ...options(f, bus), installControllers: false, taskAppIds: ["sample"],
      appRegistrySnapshot: { id: "pre-task-caller-consideration", generation: 1, entries },
      executors: {
        owner: async (attempt) => {
          callerAttempts++;
          const feedback = attempt.events.items.findLast(
            ({ event }) => event.type === "app.dependency.updated" && event.data.status === "blocked",
          )?.event.data;
          if (feedback) {
            considered = structuredClone(feedback);
            return { state: "converged", summary: "Caller considered the target admission blocker",
              facts: ["target-admission-blocked"] };
          }
          return { state: "waiting", summary: "Waiting for the target review", facts: [],
            requests: [{ id: "review", appId: "target", input: { kind: "review", data: {} } }], conditions: [{ requestId: "review", progress: "immediate" as const }] };
        },
      },
    });
    const inbox = await startAppInboxRuntime({
      db: getDb(persistDir), bus, registry, deferStart: true,
      attachTask: (input) => admitTaskInput(loadedTaskConfig(f), input),
    });
    const config = loadedTaskConfig(f);
    observeAppTaskIntent(config, { appAgent: "sample-owner", intent: {
      id: "work/caller-consideration", parentId: "operations", executor: "owner",
      outcome: "Obtain the target review", acceptance: ["Consider target admission failure"],
    } });
    const run = () => reconcileLoadedAppTaskOnce({ bus, appId: "sample", taskId: "work/caller-consideration",
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" } });
    try {
      await run();
      const request = listAppInboxItems(getDb(persistDir), { appId: "target" })[0]!;
      expect(request).toMatchObject({ source: { kind: "app", id: "sample" }, status: "pending",
        recovery: { "input-admission": { error: "target mapping temporarily unavailable", failures: 1 } } });
      expect(config.resourceStore.readTask("work/caller-consideration")?.status.phase).toBe("waiting");
      expect(callerAttempts).toBe(1);

      // The blocker was emitted before the caller committed its wait. Installed
      // recovery must return it to a later executor attempt for consideration.
      await recoverInstalledAppTasks(bus);
      await run();
      expect(callerAttempts).toBe(2);
      expect(considered).toMatchObject({ kind: "app", id: request.id, status: "blocked", result: {
        appId: "target", requestId: request.id, stage: "input-admission", disposition: "recovery-pending",
      } });
      expect(readAcceptedRuntimeAttempt(config, "work/caller-consideration")?.acceptedResult).toMatchObject({
        summary: "Caller considered the target admission blocker", facts: ["target-admission-blocked"],
      });
      // Consideration does not pretend the unanswered target obligation was fulfilled.
      expect(config.resourceStore.readTask("work/caller-consideration")?.status).toMatchObject({
        phase: "waiting", conditionIds: [`app-request:${request.id}`],
      });
    } finally {
      inbox.close();
    }
  });

  it.each(["live", "lost-notification", "restart", "owner-cancel"] as const)(
    "follows A -> B -> C -> B -> A through explicit inputs, with discussion and a blocker (%s)",
    async (route) => {
      const f = fixture();
      const persistDir = join(f.root, "state");
      let bus = eventBus();
      let host: AppInboxHost;
      const resultRefreshes: Promise<void>[] = [];
      let sourceReady = false;
      const calls: string[] = [];
      const contexts: Parameters<TaskExecutor>[0][] = [];
      const app = defineApp({
        ...definition(),
        task: ({ input }) => ({
          kind: "desired",
          intent: {
            id: String((input.data as { taskId: string }).taskId),
            parentId: "operations",
            executor: "chain",
            outcome: "Return the exact requested measurement",
            acceptance: ["Retain source facts"],
          },
        }),
      });
      const install = async () => {
        await installCoreTaskRuntimes({
          ...options(f, bus),
          installControllers: false,
          appRegistrySnapshot: { id: "explicit-chain", generation: 1, entries: [{ appDir: f.appDir, definition: app }] },
          executors: {
            chain: async (attempt) => {
              const id = attempt.task.id;
              calls.push(id);
              contexts.push(attempt);
              if (
                attempt.events.items.some(
                  ({ event }) => (event.data.request as { id?: string } | undefined)?.id === "discussion",
                )
              )
                return {
                  state: "converged",
                  summary: "We can discuss the threshold while the measurement runs",
                  facts: ["discussion"],
                };
              if (id === "C")
                return sourceReady
                  ? { state: "converged", summary: "Measured", result: { value: 17 }, facts: ["measurement:17"] }
                  : { state: "incomplete", summary: "Owner must restore the source", facts: ["source:unavailable"] };
              const feedback = attempt.events.items.findLast(({ event }) => event.type === "app.dependency.updated")
                ?.event.data;
              if (feedback?.status === "blocked")
                return {
                  state: "incomplete",
                  summary: "Owner must restore the source",
                  facts: ["source:unavailable"],
                };
              if (feedback?.status === "done")
                return {
                  state: "converged",
                  summary: "Returned the exact measurement",
                  result: feedback.result as Record<string, unknown>,
                  facts: ["measurement:17"],
                };
              return {
                state: "waiting",
                summary: "Measure through the responsible App",
                facts: [],
                conditions: [{ requestId: "measurement" }],
                requests: [
                  {
                    id: "measurement",
                    appId: "sample",
                    input: { kind: "measure", data: { taskId: id === "A" ? "B" : "C" } },
                  },
                ],
              };
            },
          },
        });
        host = new AppInboxHost({
          db: getDb(persistDir),
          apps: [app],
          attachTask: (input) => admitTaskInput(loadedTaskConfig(f), input),
          readDependency: (input) => createAppTaskCapability({ bus }).readDependency({ ...input, appDir: f.appDir }),
          onRequestUpdated(item, result, status) {
            if (route !== "live" && route !== "owner-cancel") throw new Error("Simulated missed notification");
            const event = appInputFeedbackEvent(item, result, status);
            if (event) admitLoadedCanonicalAppTaskEvent({ bus, appId: "sample", event, intent: null });
          },
        });
        bus.subscribe((event) => {
          if (event.type === "project.task.reconciled" || event.type === "app.task.cancelled") {
            const appId = String(event.data.project ?? event.data.appId ?? "");
            const taskId = String(event.data.taskId ?? "");
            if (appId && taskId) resultRefreshes.push(host.refreshTaskResults(appId, taskId));
            return;
          }
          if (event.type !== "app.input.requested") return;
          const received = host.admit({
            id: String(event.data.requestId),
            appId: "sample",
            source: { kind: "app", id: "sample" },
            input: event.data.input as { kind: string; data: unknown },
            idempotencyKey: String(event.data.idempotencyKey),
          });
          host.recoverAdmission(received.item.id);
          return { accepted: true, by: "fixture", route: "direct" };
        });
      };
      const drainResultRefreshes = async () => {
        while (resultRefreshes.length) await Promise.all(resultRefreshes.splice(0));
      };
      const run = (taskId: string) =>
        reconcileLoadedAppTaskOnce({
          bus,
          appId: "sample",
          taskId,
          dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
        });
      const refresh = async () => {
        await drainResultRefreshes();
        await host.recoverTaskResults();
        await recoverInstalledAppTasks(bus);
        await drainResultRefreshes();
      };
      const reopen = async () => {
        await drainResultRefreshes();
        host.close();
        await closeInstalledAppTaskRuntimes(bus);
        closeDb(persistDir);
        bus = eventBus();
        await install();
      };
      await install();
      try {
        host!.admit({
          id: "original",
          appId: "sample",
          source: { kind: "system", id: "owner" },
          input: { kind: "measure", data: { taskId: "A" } },
        });
        await run("A");
        await run("B");
        // An organizational child must neither gate A nor subscribe it to outcomes.
        observeAppTaskIntent(loadedTaskConfig(f), {
          appAgent: "sample-owner",
          intent: {
            id: "independent",
            parentId: "A",
            outcome: "Independent work",
            acceptance: ["Own facts"],
            executor: "chain",
          },
        });
        host!.admit({
          id: "discussion",
          appId: "sample",
          source: { kind: "human", id: "operator" },
          input: { kind: "discuss", data: { taskId: "A" } },
        });
        await run("A");
        await refresh();
        expect(host!.get("discussion")?.result?.summary).toContain("discuss the threshold");
        expect(host!.get("original")?.status).toBe("handling");
        expect(loadedTaskConfig(f).resourceStore.readTask("A")?.status.conditionIds).toHaveLength(1);
        await run("C");
        await refresh();
        if (route === "restart") {
          await reopen();
          await refresh();
        }
        await run("B");
        await refresh();
        await run("A");
        await refresh();
        expect(calls).toEqual(["A", "B", "A", "C", "B", "A"]);
        expect(host!.get("original")?.status).toBe("handling");
        expect(contexts.filter((ctx) => ctx.task.id === "B").at(-1)?.waits.open[0]?.state).toBe("false");
        expect(
          readLoadedAppTaskInputResult({
            bus,
            appDir: f.appDir,
            taskId: "A",
            admissionKey: host!.get("original")!.taskAdmissionKey!,
            kind: "report",
          })?.summary,
        ).toContain("restore the source");
        if (route === "owner-cancel") {
          const resource = loadedTaskConfig(f).resourceStore.readTask("A")!;
          cancelLoadedAppTask({
            bus,
            appId: "sample",
            taskId: "A",
            expectedGeneration: resource.metadata.generation,
            expectedResourceVersion: resource.metadata.resourceVersion,
            reason: "Owner no longer needs the measurement",
          });
        }
        sourceReady = true;
        const due = Math.max(
          ...["A", "B", "C"].map((id) => loadedTaskConfig(f).resourceStore.readTask(id)?.status.executionRetryAt ?? 0),
        );
        setSystemTime(due + 1);
        await run("C");
        await refresh();
        await run("B");
        await refresh();
        await run("A");
        await refresh();
        expect(loadedTaskConfig(f).resourceStore.readTask("B")?.status.result).toEqual({ value: 17 });
        expect(loadedTaskConfig(f).resourceStore.readTask("C")?.status.result).toEqual({ value: 17 });
        if (route === "owner-cancel") {
          expect(calls.filter((id) => id === "A")).toHaveLength(3);
          expect(host!.get("original")?.result?.summary).toContain("closed without an accepted outcome");
        } else {
          expect(host!.get("original")?.result?.result).toEqual({ value: 17 });
          const result = host!.get("original")?.result;
          await reopen();
          await refresh();
          expect(host!.get("original")?.result).toEqual(result);
        }
        for (const id of ["B", "C", "independent"]) expect(loadedTaskConfig(f).resourceStore.isCancelled(id)).toBe(false);
        expect(loadedTaskConfig(f).resourceStore.readTrigger("A")).toBeNull();
      } finally {
        host!.close();
      }
    },
  );

  it.each(["live", "restart", "missing-index", "late-index"])(
    "returns the exact saved App answer after its notification is lost (%s)",
    async (route) => {
      const f = fixture();
      const persistDir = join(f.root, "state");
      let bus = eventBus();
      let host: AppInboxHost;
      let requestId = "";
      let workerCalls = 0;
      const ownerInputs: Parameters<TaskExecutor>[0]["events"][] = [];
      const app = defineApp({
        ...definition(),
        task: () => ({
          kind: "desired",
          intent: {
            id: "work/reviewer",
            parentId: "operations",
            outcome: "Review the supplied sample",
            acceptance: ["Return the measured score"],
            executor: "reviewer",
          },
        }),
      });
      const install = async () => {
        await installCoreTaskRuntimes({
          ...options(f, bus),
          installControllers: false,
          appRegistrySnapshot: { id: "saved-answer", generation: 1, entries: [{ appDir: f.appDir, definition: app }] },
          executors: {
            owner: async (attempt) => {
              ownerInputs.push(structuredClone(attempt.events));
              if (ownerInputs.length === 1)
                return {
                  state: "waiting",
                  summary: "Waiting for the sample review",
                  facts: [],
                  requests: [{ id: "review", appId: "sample", input: { kind: "review", data: { sample: 1 } } }], conditions: [{ requestId: "review", progress: "immediate" as const }],
                };
              const answer = attempt.events.items.find(({ event }) => event.type === "app.dependency.updated");
              expect(answer?.event.data).toMatchObject({
                kind: "app",
                id: requestId,
                status: "done",
                response: "First sample: 0.92",
                result: { score: 0.92 },
                facts: ["sample:1"],
              });
              return { state: "converged", summary: "Reviewed the original answer", facts: ["sample:1"] };
            },
            reviewer: async () => {
              workerCalls++;
              return {
                state: "converged",
                summary: `Review ${workerCalls}`,
                response: workerCalls === 1 ? "First sample: 0.92" : "Later sample: 0.50",
                result: { score: workerCalls === 1 ? 0.92 : 0.5 },
                facts: [`sample:${workerCalls}`],
              };
            },
          },
        });
        host = new AppInboxHost({
          db: getDb(persistDir),
          apps: [app],
          attachTask: (input) => admitTaskInput(loadedTaskConfig(f), input),
          readDependency: (input) => createAppTaskCapability({ bus }).readDependency({ ...input, appDir: f.appDir }),
          onRequestUpdated() {
            throw new Error("Stopped before completion Event publication");
          },
        });
        bus.subscribe((event) => {
          if (event.type !== "app.input.requested") return;
          const data = event.data;
          requestId = String(data.requestId);
          const received = host.admit({
            id: requestId,
            appId: "sample",
            source: { kind: "app", id: "sample" },
            input: data.input as { kind: string; data: unknown },
            idempotencyKey: String(data.idempotencyKey),
          });
          host.recoverAdmission(received.item.id);
          return { accepted: true, by: "fixture-admission", route: "direct" };
        });
      };
      const run = (taskId: string) =>
        reconcileLoadedAppTaskOnce({
          bus,
          appId: "sample",
          taskId,
          dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
        });
      const reopen = async () => {
        host!.close();
        await closeInstalledAppTaskRuntimes(bus);
        closeDb(persistDir);
        bus = eventBus();
        await install();
      };
      const recoverIndexedOwner = async () => {
        const queued: string[] = [];
        const scheduler = new AppTaskRecoveryScheduler({
          source: loadedTaskConfig(f).resourceStore,
          now: () => Date.now() + 300_001,
          enqueue: (id) => queued.push(id),
        });
        try {
          scheduler.recover();
          expect(queued).toContain("work/owner");
          await run("work/owner");
        } finally {
          scheduler.close();
        }
      };
      await install();
      observeAppTaskIntent(loadedTaskConfig(f), {
        appAgent: "sample-owner",
        intent: {
          id: "work/owner",
          parentId: "operations",
          outcome: "Judge the first sample",
          acceptance: ["Use the exact requested review"],
          executor: "owner",
        },
      });
      await run("work/owner");
      const repairsLegacyIndex = route === "missing-index" || route === "late-index";
      if (repairsLegacyIndex) {
        const store = loadedTaskConfig(f).resourceStore;
        store.setRecoveryState("work/owner", {
          ready: false,
          changed: false,
          nextCheckAt: route === "missing-index" ? null : Date.now() + 86_400_000,
        });
        const before = store.readTaskContext({ taskIds: ["work/owner"] });
        // No answer exists during startup. A later missed answer must still
        // be discoverable through the repaired index, without a global replay.
        await reopen();
        await recoverIndexedOwner();
        expect(ownerInputs).toHaveLength(1);
        expect(loadedTaskConfig(f).resourceStore.readTaskContext({ taskIds: ["work/owner"] })).toEqual(before);
      }
      await run("work/reviewer");
      await host!.recoverTaskResults();
      expect(host!.get(requestId)).toMatchObject({ status: "done", result: { result: { score: 0.92 } } });
      expect(loadedTaskConfig(f).resourceStore.readTask("work/owner")?.status.phase).toBe("waiting");
      expect(
        getDb(persistDir)
          .prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'app.dependency.updated'")
          .get(),
      ).toEqual({ n: 0 });

      // The destination keeps running; its newer answer must not replace this caller's receipt.
      host!.admit({
        id: "later-input",
        appId: "sample",
        source: { kind: "system", id: "later" },
        input: { kind: "review", data: { sample: 2 } },
      });
      await run("work/reviewer");
      await host!.recoverTaskResults();
      expect(workerCalls).toBe(2);
      // A saved answer to a system input is not a return link to this App.
      const config = loadedTaskConfig(f);
      observeAppTaskIntent(config, {
        appAgent: "sample-owner",
        intent: {
          id: "work/unrelated",
          parentId: "operations",
          outcome: "Wait for an unrelated fact",
          acceptance: ["Observe the authorized fact"],
          executor: "owner",
        },
      });
      const unrelated = claimObservedAppTask(config, {
        taskId: "work/unrelated",
        appAgent: "sample-owner",
        handler: "executor:owner",
      });
      if (unrelated.kind !== "claimed") throw new Error("Expected unrelated Task claim");
      deferAppTask(config, unrelated, {
        disposition: "waiting",
        summary: "Waiting for an unrelated fact",
        conditions: [
          {
            id: "not-the-caller",
            type: "app.dependency.updated",
            subject: "id:later-input",
            expected: { field: "status", equals: "done" },
            owner: "app:sample",
          },
        ],
      });
      if (route === "restart") await reopen();
      if (repairsLegacyIndex) {
        await recoverIndexedOwner();
      } else {
        await recoverInstalledAppTasks(bus);
        await recoverInstalledAppTasks(bus);
        await run("work/owner");
      }
      expect(ownerInputs).toHaveLength(2);
      expect(ownerInputs[1]!.items.filter(({ event }) => event.type === "app.dependency.updated")).toHaveLength(1);
      expect(readAcceptedRuntimeAttempt(loadedTaskConfig(f), "work/owner")?.acceptedResult?.summary).toBe(
        "Reviewed the original answer",
      );
      await recoverInstalledAppTasks(bus);
      await run("work/owner");
      expect(ownerInputs).toHaveLength(2);
      expect(workerCalls).toBe(2);
      expect(loadedTaskConfig(f).resourceStore.readTask("work/unrelated")?.status.phase).toBe("waiting");
      expect(loadedTaskConfig(f).resourceStore.readTrigger("work/unrelated")).toBeNull();
      expect(loadedTaskConfig(f).resourceStore.isCancelled("work/owner")).toBe(false);
      host!.close();
    },
  );

  it("recovers missed answers in code without repeatedly invoking a waiting owner", async () => {
    const runTrial = async (automaticRecovery: boolean) => {
      const f = fixture();
      const persistDir = join(f.root, "state");
      const bus = eventBus();
      const writer = new DbWriter(persistDir);
      let droppedNotifications = 0;
      let notificationLostAt = 0;
      bus.setPersistenceSubscriber((event) => {
        if (
          event.type === "app.dependency.updated" &&
          event.data.status === "done" &&
          (event.data.result as { score?: number } | undefined)?.score === 0.92
        ) {
          droppedNotifications += 1;
          notificationLostAt = Date.now();
          throw new Error("Fixture deliberately lost the original completion notification before journaling");
        }
        writer.handler(event);
      });
      bus.setDeliveryRecorder(writer.recordDelivery);

      let releaseFirstReview = () => {};
      const firstReviewGate = new Promise<void>((resolve) => {
        releaseFirstReview = resolve;
      });
      let reviewerCalls = 0;
      let unrelatedCalls = 0;
      const ownerInputs: Parameters<TaskExecutor>[0]["events"][] = [];
      const ownerDispatches: Array<{ at: number; eventTypes: string[] }> = [];
      let executorReturnedAt = 0;
      let laterAnswerSavedAt = 0;
      const app = defineApp({
        ...definition(),
        tasks: { ...definition().tasks!, maxConcurrent: 2 },
        task: ({ input }) => {
          const kind = input.kind;
          return {
            kind: "desired",
            intent: {
              id: kind === "owner" ? "work/owner" : kind === "unrelated" ? "work/unrelated" : "work/reviewer",
              parentId: "operations",
              outcome:
                kind === "owner"
                  ? "Judge the first sample"
                  : kind === "unrelated"
                    ? "Wait for an unrelated fact"
                    : "Review the supplied sample",
              acceptance: [kind === "owner" ? "Use the exact requested review" : "Return the requested evidence"],
              executor: kind === "owner" ? "owner" : kind === "unrelated" ? "unrelated" : "reviewer",
            },
          };
        },
      });
      const registry = new AppRegistry(async () => [{ appDir: f.appDir, definition: app }]);
      await registry.reload();
      const { installed } = await installCoreTaskRuntimes({
        ...options(f, bus),
        hostCapacity: new HostCapacity(3),
        appRegistrySnapshot: registry.snapshot(),
        executors: {
          owner: async (attempt) => {
            ownerInputs.push(structuredClone(attempt.events));
            ownerDispatches.push({ at: Date.now(), eventTypes: attempt.events.items.map((item) => item.event.type) });
            const answer = attempt.events.items.find(({ event }) => event.type === "app.dependency.updated");
            if (answer) {
              expect(answer.event.data).toMatchObject({
                kind: "app",
                status: "done",
                response: "First sample: 0.92",
                result: { score: 0.92 },
                facts: ["sample:1"],
              });
              executorReturnedAt = Date.now();
              return {
                state: "converged",
                summary: "Reviewed the original saved answer",
                facts: ["sample:1"],
                result: { acceptedScore: 0.92 },
              };
            }
            return {
              state: "waiting",
              summary: "Waiting for the exact first review",
              facts: [],
              requests: [{ id: "review", appId: "sample", input: { kind: "review", data: { sample: 1 } } }], conditions: [{ requestId: "review", progress: "immediate" as const }],
            };
          },
          reviewer: async () => {
            reviewerCalls += 1;
            if (reviewerCalls === 1) await firstReviewGate;
            return {
              state: "converged",
              summary: reviewerCalls === 1 ? "Reviewed first sample" : "Reviewed later sample",
              response: reviewerCalls === 1 ? "First sample: 0.92" : "Later sample: 0.50",
              result: { score: reviewerCalls === 1 ? 0.92 : 0.5 },
              facts: [`sample:${reviewerCalls}`],
            };
          },
          unrelated: async () => {
            unrelatedCalls += 1;
            return {
              state: "waiting",
              summary: "Waiting for an unrelated fact",
              facts: [],
              conditions: [
                {
                  id: "independent-obligation",
                  type: "sample.independent",
                  subject: "sample:independent",
                  expected: true,
                  owner: "app:sample",
                },
              ],
            };
          },
        },
      });
      const tasks = createAppTaskCapability({ bus });
      const inbox = await startAppInboxRuntime({
        registry,
        db: getDb(persistDir),
        bus,
        attachTask: (input) => tasks.attach(input),
        readDependency: (input) => tasks.readDependency(input),
        scanIntervalMs: 60_000,
      });
      await inbox.start();
      const events = createEventInterface({
        bus,
        db: getDb(persistDir),
        hasApp: (id) => inbox.host.hasApp(id),
        validateAppInput: (id, input) => inbox.host.assertAcceptsInput(id, input),
      });
      const admit = (input: {
        appId: string;
        idempotencyKey: string;
        source: { kind: "system"; id: string };
        input: { kind: string; data: unknown };
      }) =>
        events.publish(
          {
            type: "app.input.requested",
            target: { appId: input.appId },
            idempotencyKey: input.idempotencyKey,
            data: { input: input.input },
          },
          { source: "control-socket", inputSource: input.source },
        );
      const waitFor = async (description: string, predicate: () => boolean, timeoutMs = 15_000) => {
        const deadline = performance.now() + timeoutMs;
        while (!predicate() && performance.now() < deadline) await Bun.sleep(10);
        if (!predicate())
          console.info(
            "automatic-recovery-timeout",
            description,
            { recoveryScans, ownerDispatches },
          );
        expect(predicate(), `Timed out waiting for ${description}`).toBeTrue();
      };
      const admissionTimes: Record<string, number> = {};
      const recoveryScans: Array<{ at: number; taskIds: string[] }> = [];
      const config = loadedTaskConfig(f);
      let quietRecoveryChecks = 0;
      const stopCheckLog = addLogSubscriber((level, message) => {
        if (level === "debug" && message === "[app-task:sample] work/owner check: waiting") quietRecoveryChecks++;
      });
      const source = installed[0]!.resourceStore;
      const listRecoveryCandidates = source.listRecoveryCandidates.bind(source);
      // Accelerate only the fixture's mechanical recovery clock. The production
      // scheduler and ordinary Task dispatch still run on real timers.
      const nextDueAt = source.nextDueAt.bind(source);
      source.nextDueAt = () => {
        const due = nextDueAt();
        return due === null ? null : Math.min(due, Date.now() + 200);
      };
      source.listRecoveryCandidates = ((...args: Parameters<typeof source.listRecoveryCandidates>) => {
        const page = listRecoveryCandidates(Date.now() + 300_001, args[1], args[2]);
        recoveryScans.push({ at: Date.now(), taskIds: page.items.map((item) => item.taskId) });
        // After losing completion, hold this candidate until a newer answer
        // exists on the destination. Recovery must still return the original.
        const items = automaticRecovery
          ? page.items.filter((item) => item.taskId !== "work/owner" || !notificationLostAt || laterAnswerSavedAt > 0)
          : [];
        return { ...page, items };
      }) as typeof source.listRecoveryCandidates;

      try {
        admissionTimes.unrelated = Date.now();
        admit({
          appId: "sample",
          idempotencyKey: `automatic-recovery:unrelated:${automaticRecovery}`,
          source: { kind: "system", id: "fixture" },
          input: { kind: "unrelated", data: {} },
        });
        await waitFor(
          "the independent obligation",
          () => config.resourceStore.readTask("work/unrelated")?.status.phase === "waiting",
        );
        const unrelatedBefore = structuredClone(config.resourceStore.readTask("work/unrelated"));
        const unrelatedConditionsBefore = structuredClone(config.resourceStore.readTaskConditions("work/unrelated"));

        admissionTimes.owner = Date.now();
        admit({
          appId: "sample",
          idempotencyKey: `automatic-recovery:owner:${automaticRecovery}`,
          source: { kind: "system", id: "fixture" },
          input: { kind: "owner", data: {} },
        });
        await waitFor(
          "the owner wait and blocked producer",
          () => config.resourceStore.readTask("work/owner")?.status.phase === "waiting" && reviewerCalls === 1,
        );
        const originalRequest = listAppInboxItems(getDb(persistDir)).find(
          (item) => item.source.kind === "app" && item.input.kind === "review",
        );
        expect(originalRequest).toBeDefined();

        if (automaticRecovery) {
          await waitFor("three mechanical checks while the answer is still pending", () => quietRecoveryChecks >= 3);
          expect(readTaskChecks(bus).counts.waiting).toBeGreaterThanOrEqual(quietRecoveryChecks);
          expect(readTaskChecks(bus).examples).toContainEqual({ appId: "sample", taskId: "work/owner", outcome: "waiting" });
          expect(ownerInputs).toHaveLength(1);
          expect(config.resourceStore.readTask("work/owner")?.status.reviewAt).toBeUndefined();
        }
        releaseFirstReview();
        await waitFor(
          "the exact producer result to be saved despite notification loss",
          () => inbox.host.get(originalRequest!.id)?.status === "done" && droppedNotifications === 1,
        );
        expect(
          getDb(persistDir)
            .prepare(
              "SELECT COUNT(*) AS n FROM events WHERE event_type = 'app.dependency.updated' AND json_extract(data, '$.id') = ?",
            )
            .get(originalRequest!.id),
        ).toEqual({ n: 0 });

        admissionTimes.later = Date.now();
        admit({
          appId: "sample",
          idempotencyKey: `automatic-recovery:later:${automaticRecovery}`,
          source: { kind: "system", id: "fixture" },
          input: { kind: "review", data: { sample: 2 } },
        });
        await waitFor("the newer destination answer", () =>
          listAppInboxItems(getDb(persistDir)).some(
            (item) =>
              item.source.kind === "system" &&
              item.input.kind === "review" &&
              item.status === "done" &&
              (item.result?.result as { score?: number } | undefined)?.score === 0.5,
          ),
        );
        const laterRequest = listAppInboxItems(getDb(persistDir)).find(
          (item) => item.source.kind === "system" && item.input.kind === "review",
        )!;
        expect(laterRequest.completedAt).toBeDefined();
        laterAnswerSavedAt = laterRequest.completedAt!;

        if (automaticRecovery) {
          await waitFor(
            "automatic recovery query, exact saved-answer replay, and accepted owner result",
            () =>
              readAcceptedRuntimeAttempt(config, "work/owner")?.acceptedResult?.summary ===
              "Reviewed the original saved answer",
          );
          const exactAnswer = ownerInputs
            .flatMap((batch) => batch.items)
            .find(({ event }) => event.type === "app.dependency.updated")?.event.data;
          expect(exactAnswer).toMatchObject({ id: originalRequest!.id, result: { score: 0.92 } });
          expect(exactAnswer?.id).not.toBe(laterRequest.id);
          const dueQuery = recoveryScans.find(
            (scan) => scan.at >= notificationLostAt && scan.taskIds.includes("work/owner"),
          );
          const dueReviewDispatch = ownerDispatches.find(
            (dispatch) => dispatch.at >= notificationLostAt && !dispatch.eventTypes.includes("app.dependency.updated"),
          );
          const exactAnswerDispatch = ownerDispatches.find(
            (dispatch) => dispatch.at >= notificationLostAt && dispatch.eventTypes.includes("app.dependency.updated"),
          );
          const acceptedAttempt = readAcceptedRuntimeAttempt(config, "work/owner");
          expect(dueQuery).toBeDefined();
          expect(dueReviewDispatch).toBeUndefined();
          expect(ownerInputs).toHaveLength(2);
          expect(exactAnswerDispatch).toBeDefined();
          expect(dueQuery!.at).toBeLessThanOrEqual(exactAnswerDispatch!.at);
          expect(laterAnswerSavedAt).toBeLessThanOrEqual(exactAnswerDispatch!.at);
          expect(exactAnswerDispatch!.at).toBeLessThanOrEqual(executorReturnedAt);
          expect(acceptedAttempt?.acceptedResult).toMatchObject({
            state: "converged",
            result: { acceptedScore: 0.92 },
          });
          expect(acceptedAttempt?.metadata.id).toBe(
            config.resourceStore.readTask("work/owner")?.status.observedAttemptId,
          );
          expect(acceptedAttempt?.finishedAt).toBeDefined();
          const acceptedPersistedAt = Date.parse(acceptedAttempt!.finishedAt!);
          expect(acceptedPersistedAt).toBeGreaterThanOrEqual(executorReturnedAt);
          expect(config.resourceStore.readTaskConditions("work/owner")).toEqual([]);
          const storedOwner = config.resourceStore.readTask("work/owner");
          expect(storedOwner?.status.reviewAt).toBeUndefined();
          expect(storedOwner?.status.executionRetryAt).toBeUndefined();
          expect(
            getDb(persistDir)
              .prepare("SELECT next_check_at FROM app_tasks WHERE app_id = ? AND task_id = ?")
              .get("sample", "work/owner"),
          ).toEqual({ next_check_at: null });
          expect(reviewerCalls).toBe(2);
          expect(unrelatedCalls).toBe(1);
          expect(config.resourceStore.readTask("work/unrelated")).toEqual(unrelatedBefore);
          expect(config.resourceStore.readTaskConditions("work/unrelated")).toEqual(unrelatedConditionsBefore);
          const settledCounts = { owner: ownerInputs.length, reviewer: reviewerCalls, unrelated: unrelatedCalls };
          await Bun.sleep(1_400);
          expect({ owner: ownerInputs.length, reviewer: reviewerCalls, unrelated: unrelatedCalls }).toEqual(
            settledCounts,
          );
          console.info(
            "automatic-recovery-evidence",
            JSON.stringify({
              automaticRecovery,
              taskIds: { owner: "work/owner", producer: "work/reviewer", unrelated: "work/unrelated" },
              requestIds: { original: originalRequest!.id, later: laterRequest.id },
              admissionTimes,
              notificationLostAt,
              recoveryScans: recoveryScans.filter((scan) => scan.at >= notificationLostAt),
              ownerDispatches,
              route:
                "installed indexed scheduler -> code recovery of exact saved answer -> one owner attempt",
              scope:
                "in-process installed Task runtime with deterministic executors and a real timer; fixture accelerates the indexed recovery clock, not default timing, native agent judgment, restart, or OS/daemon proof",
              executorReturnedAt,
              acceptedAttempt: {
                id: acceptedAttempt!.metadata.id,
                finishedAt: acceptedAttempt!.finishedAt,
              },
              laterAnswerSavedAt,
            }),
          );
        } else {
          await waitFor("the disconnected nearest-due query to select the owner", () =>
            recoveryScans.some((scan) => scan.at >= notificationLostAt && scan.taskIds.includes("work/owner")),
          );
          await Bun.sleep(1_400);
          expect(readAcceptedRuntimeAttempt(config, "work/owner")?.acceptedResult?.summary).not.toBe(
            "Reviewed the original saved answer",
          );
          expect(ownerInputs).toHaveLength(1);
          expect(config.resourceStore.readTask("work/unrelated")).toEqual(unrelatedBefore);
          expect(config.resourceStore.readTaskConditions("work/unrelated")).toEqual(unrelatedConditionsBefore);
          console.info(
            "automatic-recovery-control",
            JSON.stringify({
              automaticRecovery,
              originalRequestId: originalRequest!.id,
              notificationLostAt,
              suppressedCandidates: recoveryScans.filter((scan) => scan.at >= notificationLostAt),
              ownerDispatches,
            }),
          );
        }
      } finally {
        releaseFirstReview();
        source.listRecoveryCandidates = listRecoveryCandidates;
        stopCheckLog();
        source.nextDueAt = nextDueAt;
        inbox.close();
        await closeInstalledAppTaskRuntimes(bus);
        closeDb(persistDir);
      }
    };

    await runTrial(true);
    await runTrial(false);
  }, 40_000);

  it.each(["live", "lost", "restart"])(
    "returns one blocker and the later exact answer through the same caller wait (%s)",
    async (route) => {
      const f = fixture();
      const persistDir = join(f.root, "state");
      let bus = eventBus();
      let host: AppInboxHost;
      let requestId = "";
      let succeed = false;
      let failures = 0;
      const diagnostics: AgentEvent[] = [];
      const inputs: Parameters<TaskExecutor>[0]["events"][] = [];
      const app = defineApp({
        ...definition(),
        // This feedback-ordering trial includes three failures before repair.
        tasks: { ...definition().tasks, maxConsecutiveFailures: 4 },
        task: ({ input }) => ({ kind: "desired", intent: {
          id: input.kind === "review" ? "work/caller" : "work/collector",
          parentId: "operations", outcome: "Complete the assigned work",
          acceptance: ["Return facts"], executor: input.kind === "review" ? "caller" : "collector",
        } }),
      });
      const install = async () => {
        bus.listen((event) => {
          if (event.type === "project.task.reconciled")
            diagnostics.push(structuredClone(event));
        });
        await installCoreTaskRuntimes({
          ...options(f, bus), installControllers: false,
          appRegistrySnapshot: { id: "feedback", generation: 1, entries: [{ appDir: f.appDir, definition: app }] },
          executors: {
            caller: async (attempt) => {
              inputs.push(structuredClone(attempt.events));
              if (inputs.length === 1) return {
                state: "waiting", summary: "Waiting for the assigned sample", facts: [],
                requests: [{ id: "sample", appId: "sample", input: { kind: "collect", data: { sample: 1 } } }], conditions: [{ requestId: "sample", progress: "immediate" as const }],
              };
              if (inputs.length === 2)
                return { state: "incomplete", summary: "Need the owner to restore the source", facts: ["HTTP:503"] };
              return { state: "converged", summary: "Reviewed exact facts", facts: ["sample:1"] };
            },
            collector: async () => succeed
              ? { state: "converged", summary: "Collected sample", result: { score: 0.92 }, facts: ["sample:1"] }
              : { state: "incomplete", summary: `Source unavailable (${++failures})`, facts: ["HTTP:503"] },
          },
        });
        host = new AppInboxHost({
          db: getDb(persistDir), apps: [app],
          attachTask: (input) => admitTaskInput(loadedTaskConfig(f), input),
          readDependency: (input) => createAppTaskCapability({ bus }).readDependency({ ...input, appDir: f.appDir }),
          onRequestUpdated(item, result, status) {
            if (route !== "live") throw new Error("Notification lost");
            const event = appInputFeedbackEvent(item, result, status)!;
            admitLoadedCanonicalAppTaskEvent({ bus, appId: "sample", event, intent: null });
          },
        });
        bus.subscribe((event) => {
          if (event.type !== "app.input.requested") return;
          requestId = String(event.data.requestId);
          const received = host.admit({ id: requestId, appId: "sample", source: { kind: "app", id: "sample" },
            input: event.data.input as { kind: string; data: unknown }, idempotencyKey: String(event.data.idempotencyKey) });
          host.recoverAdmission(received.item.id);
          return { accepted: true, by: "fixture", route: "direct" };
        });
      };
      const run = (taskId: string) => reconcileLoadedAppTaskOnce({
        bus, appId: "sample", taskId,
        dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
      });
      await install();
      host!.admit({ id: "original-ask", appId: "sample", source: { kind: "system", id: "owner" },
        input: { kind: "review", data: { sample: 1 } } });
      await run("work/caller");
      await run("work/collector");
      await host!.recoverTaskResults();
      const item = host!.get(requestId)!;
      expect(item.status).toBe("handling");
      const exact = () => readLoadedAppTaskInputResult({ bus, appDir: f.appDir, taskId: "work/collector",
        admissionKey: item.taskAdmissionKey!, kind: "report" });
      const first = exact();
      expect(first?.summary).toBe("Source unavailable (1)");
      if (route === "restart") {
        host!.close();
        await closeInstalledAppTaskRuntimes(bus);
        closeDb(persistDir);
        bus = eventBus();
        await install();
        expect(exact()).toEqual(first);
      }
      await recoverInstalledAppTasks(bus);
      await run("work/caller");
      expect(inputs).toHaveLength(2);
      expect(inputs[1]!.items.find(({ event }) => event.type === "app.dependency.updated")?.event.data)
        .toMatchObject({ id: requestId, status: "blocked", summary: "Source unavailable (1)", facts: ["HTTP:503"] });
      expect(readLoadedAppTaskInputResult({ bus, appDir: f.appDir, taskId: "work/caller",
        admissionKey: host!.get("original-ask")!.taskAdmissionKey!, kind: "report" })?.summary)
        .toBe("Need the owner to restore the source");
      expect(loadedTaskConfig(f).resourceStore.readTask("work/caller")?.status.phase).toBe("pending");
      const conditionId = `app-request:${requestId}`;
      const condition = () => loadedTaskConfig(f).resourceStore.readTaskConditions("work/caller")
        .find((entry) => entry.metadata.id === conditionId);
      expect(condition()?.status).toMatchObject({ state: "false", observed: { state: "blocked" } });
      expect(readAppTaskWaitPromptContext(loadedTaskConfig(f).resourceStore, getDb(persistDir), "work/caller").open)
        .toEqual(expect.arrayContaining([expect.objectContaining({ dependency: expect.objectContaining({ reports: expect.objectContaining({ failure: expect.objectContaining({ summary: "Source unavailable (1)" }) }) }) })]));
      const retainedRetry = loadedTaskConfig(f).resourceStore.readTrigger("work/caller");
      for (let retry = 0; retry < 2; retry++) {
        const retryAt = loadedTaskConfig(f).resourceStore.readTask("work/collector")!.status.executionRetryAt!;
        setSystemTime(retryAt + 1);
        await run("work/collector");
        await host!.recoverTaskResults();
        await recoverInstalledAppTasks(bus);
        expect(exact()).toEqual(first);
        expect(loadedTaskConfig(f).resourceStore.readTrigger("work/caller")).toEqual(retainedRetry);
        expect(host!.get(requestId)?.status).toBe("handling");
      }
      expect(failures).toBe(3);
      succeed = true;
      setSystemTime(loadedTaskConfig(f).resourceStore.readTask("work/collector")!.status.executionRetryAt! + 1);
      await run("work/collector");
      await host!.recoverTaskResults();
      await recoverInstalledAppTasks(bus);
      expect(condition()?.status.state).toBe("true");
      // The caller reported incomplete too, so it may still have its own
      // backoff after the collector is ready. Follow that saved schedule.
      const callerRetryAt = loadedTaskConfig(f).resourceStore.readTask("work/caller")!.status.executionRetryAt;
      if (callerRetryAt && callerRetryAt > Date.now()) setSystemTime(callerRetryAt + 1);
      // Keep the claim preconditions if the caller unexpectedly fails to resume.
      const beforeFinal = {
        now: Date.now(),
        task: loadedTaskConfig(f).resourceStore.readTask("work/caller"),
        trigger: loadedTaskConfig(f).resourceStore.readTrigger("work/caller"),
      };
      await run("work/caller");
      expect(inputs, JSON.stringify({ route, beforeFinal, now: Date.now(), diagnostics })).toHaveLength(3);
      expect(inputs[2]!.items.find(({ event }) => event.type === "app.dependency.updated" && event.data.status === "done")?.event.data)
        .toMatchObject({ id: requestId, status: "done", result: { score: 0.92 } });
      for (const input of inputs)
        expect([...input.items, ...(input.continuedInputs ?? [])].some(({ event }) =>
          event.type === "app.task.requested" && (event.data as { request?: { id?: string } }).request?.id === "original-ask"))
          .toBe(true);
      expect(readAcceptedRuntimeAttempt(loadedTaskConfig(f), "work/caller")?.acceptedResult?.summary)
        .toBe("Reviewed exact facts");
      expect(loadedTaskConfig(f).resourceStore.readTask("work/caller")?.status.phase).toBe("converged");
      expect(host!.get(requestId)?.status).toBe("done");
      expect(exact()).toEqual(first);
      expect(loadedTaskConfig(f).resourceStore.isCancelled("work/collector")).toBe(false);
      expect(loadedTaskConfig(f).resourceStore.isCancelled("work/caller")).toBe(false);
      await recoverInstalledAppTasks(bus);
      await run("work/caller");
      expect(inputs).toHaveLength(3);
      // Later input on this still-open worker must not inherit the first input's report.
      host!.admit({ id: "later-ask", appId: "sample", source: { kind: "system", id: "later" },
        input: { kind: "collect", data: { sample: 2 } } });
      const laterKey = host!.get("later-ask")!.taskAdmissionKey!;
      const laterReport = () => readLoadedAppTaskInputResult({ bus, appDir: f.appDir,
        taskId: "work/collector", admissionKey: laterKey, kind: "report" });
      expect(laterReport()).toBeNull();
      succeed = false;
      await run("work/collector");
      expect(laterReport()?.summary).toBe("Source unavailable (4)");
      expect(laterReport()?.attemptId).not.toBe(first?.attemptId);
      expect(exact()).toEqual(first);
      await host!.recoverTaskResults();
      await recoverInstalledAppTasks(bus);
      expect(host!.get(requestId)?.result?.result).toEqual({ score: 0.92 });
      expect(loadedTaskConfig(f).resourceStore.readTrigger("work/caller")).toBeNull();
      host!.close();
    },
  );

  it("preserves one accepted App request across a rejected attempt and its retry", () => {
    const f = fixture();
    const bus = eventBus();
    const persistDir = join(f.root, "state");
    const emitted: AgentEvent[] = [];
    bus.subscribe((event) => {
      emitted.push(event);
      if (event.type === "app.input.requested") {
        return { accepted: true, by: "test-app-inbox", route: "direct" };
      }
    });
    const config = loadedTaskConfig(f, persistDir);
    const intent = {
      id: "work/rejected-attempt-retry",
      parentId: "operations",
      outcome: "Use one independent review",
      acceptance: ["The review result is considered"],
    };
    observeAppTaskIntent(config, { intent, appAgent: "sample-owner" });
    const initial = claimObservedAppTask(config, {
      taskId: intent.id,
      appAgent: "sample-owner",
      handler: "agent:sample-owner",
      reason: "test",
    });
    if (initial.kind !== "claimed") throw new Error("expected initial claim");
    const resourceStore = config.resourceStore;
    const descriptor = {
      id: "sample",
      appDir: f.appDir,
      projectDir: f.appDir,
      agent: "sample-owner",
      app: definition(),
      reconciliationPaused: false,
      resourceStore,
    };
    const dependency = {
      id: "review",
      appId: "evaluation",
      input: { kind: "deep-scan", data: { reason: "one durable review" } },
    };
    const conditions = admitTaskAppDependencies({
      opts: { ...options(f, bus), persistDir },
      descriptor,
      claim: initial,
      dependencies: [dependency],
    });
    const requestId = conditions[0]!.subject.slice("id:".length);
    const requestedEvent = emitted.find(
      (event) => event.type === "app.input.requested" && event.data.requestId === requestId,
    );
    const idempotencyKey = requestedEvent?.data.idempotencyKey;
    if (typeof idempotencyKey !== "string") throw new Error("expected emitted App request lineage key");
    createAppInboxItem(getDb(persistDir), {
      id: requestId,
      appId: "evaluation",
      source: { kind: "app", id: "sample" },
      input: dependency.input,
      idempotencyKey,
    });
    expect(
      deferAppTask(config, initial, {
        disposition: "waiting",
        summary: "Waiting for the independent review",
        facts: ["review request accepted"],
        conditions,
      }),
    ).toMatchObject({ status: "applied" });

    observeAppTaskIntent(config, {
      intent,
      appAgent: "sample-owner",
      trigger: {
        type: "app.task.requested",
        source: "human",
        target: { project: "sample", taskId: intent.id },
        data: { message: "Why is this still waiting?" },
      },
    });
    const rejected = claimObservedAppTask(config, {
      taskId: intent.id,
      appAgent: "sample-owner",
      handler: "agent:sample-owner",
      reason: "feedback",
    });
    if (rejected.kind !== "claimed") throw new Error("expected feedback claim");
    expect(releaseStaleAppTaskResult(config, rejected, "invalid handler result")).toMatchObject({
      status: "released",
    });

    const retry = claimObservedAppTask(config, {
      taskId: intent.id,
      appAgent: "sample-owner",
      handler: "agent:sample-owner",
      reason: "retry",
    });
    if (retry.kind !== "claimed") throw new Error("expected retry claim");
    expect(readTaskSnapshot(config).resources?.[intent.id]?.status).toMatchObject({
      phase: "running",
      observedGeneration: 1,
      conditionIds: [`app-request:${requestId}`],
    });
    expect(readAppTaskWaitPromptContext(resourceStore, getDb(persistDir), intent.id)).toMatchObject({
      open: [
        {
          conditionId: `app-request:${requestId}`,
          dependency: { requestId, appId: "evaluation", status: "pending" },
        },
      ],
    });

    const emittedBeforeRetry = emitted.length;
    expect(
      admitTaskAppDependencies({
        opts: { ...options(f, bus), persistDir },
        descriptor,
        claim: retry,
        existingConditions: [],
        dependencies: [dependency],
      }),
    ).toEqual(conditions);
    expect(emitted).toHaveLength(emittedBeforeRetry);
    expect(
      listAppInboxItems(getDb(persistDir), { appId: "evaluation" }).filter(
        (item) => item.source.kind === "app" && item.source.id === "sample",
      ),
    ).toHaveLength(1);
  });

  it("reuses a create-work request when the agent reports its resolved Task", () => {
    const f = fixture();
    const bus = eventBus();
    bus.subscribe((event) =>
      event.type === "app.input.requested" ? { accepted: true, by: "test-app-inbox", route: "direct" } : undefined,
    );
    const persistDir = join(f.root, "state");
    const config = loadedTaskConfig(f, persistDir);
    observeAppTaskIntent(config, {
      intent: {
        id: "work/reuse-created-task",
        parentId: "operations",
        outcome: "Reuse one independent review",
        acceptance: ["The review result is considered"],
      },
      appAgent: "sample-owner",
    });
    const claim = claimObservedAppTask(config, {
      taskId: "work/reuse-created-task",
      appAgent: "sample-owner",
      handler: "agent:sample-owner",
      reason: "test",
    });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    const resourceStore = config.resourceStore;
    const descriptor = {
      id: "sample",
      appDir: f.appDir,
      projectDir: f.appDir,
      agent: "sample-owner",
      app: definition(),
      reconciliationPaused: false,
      resourceStore,
    };
    const dependency = { kind: "deep-scan", data: { reason: "original" } };
    const first = admitTaskAppDependencies({
      opts: { ...options(f, bus), persistDir },
      descriptor,
      claim,
      dependencies: [{ id: "review", appId: "evaluation", input: dependency }],
    });
    const requestId = first[0]!.subject.slice("id:".length);
    const db = getDb(persistDir);
    createAppInboxItem(db, {
      id: requestId,
      appId: "evaluation",
      source: { kind: "app", id: "sample" },
      input: dependency,
    });
    const requestClaim = claimAppInboxItem(db, requestId, "test", 1_000, Date.now());
    if (!requestClaim) throw new Error("expected request claim");
    expect(waitAppInboxClaim(db, requestClaim, { kind: "task", id: "review/resolved" }, { now: Date.now() })).toBe(
      true,
    );

    expect(
      admitTaskAppDependencies({
        opts: { ...options(f, bus), persistDir },
        descriptor,
        claim,
        existingConditions: first,
        dependencies: [
          {
            id: requestId,
            appId: "evaluation",
            taskId: "review/resolved",
            input: { kind: "deep-scan", data: { reason: "agent restatement is not authority" } },
          },
        ],
      }),
    ).toEqual(first);
  });

  it.each([false, true])("reattaches an exact live request after recovery (requirements revised: %s)", (revised) => {
    const f = fixture();
    const bus = eventBus();
    const persistDir = join(f.root, "state");
    const emitted: Array<Record<string, unknown>> = [];
    bus.subscribe((event) => emitted.push(event as unknown as Record<string, unknown>));
    const config = loadedTaskConfig(f, persistDir);
    observeAppTaskIntent(config, {
      intent: {
        id: "work/reattach-request",
        parentId: "operations",
        outcome: "Recover one independent review",
        acceptance: ["The review result is considered"],
      },
      appAgent: "sample-owner",
    });
    const claim = claimObservedAppTask(config, {
      taskId: "work/reattach-request",
      appAgent: "sample-owner",
      handler: "agent:sample-owner",
      reason: "recovery",
    });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    const requestId = "appdep_existing";
    const requestInput = { kind: "deep-scan", data: { reason: "original" } };
    const db = getDb(persistDir);
    createAppInboxItem(db, {
      id: requestId,
      appId: "evaluation",
      creator: { appId: "sample", taskId: claim.taskId },
      source: { kind: "app", id: "sample" },
      input: requestInput,
      idempotencyKey: `task-dependency:sample:${claim.taskId}:${claim.generation}:review:existing`,
      now: 1,
    });
    const requestClaim = claimAppInboxItem(db, requestId, "test", 1_000, 2);
    if (!requestClaim) throw new Error("expected request claim");
    expect(waitAppInboxClaim(db, requestClaim, { kind: "task", id: "review/resolved" }, { now: 3 })).toBe(true);
    let activeClaim = claim;
    if (revised) {
      observeAppTaskIntent(config, { appAgent: "sample-owner", intent: { ...claim.intent, outcome: "Review the revised scope" } });
      releaseStaleAppTaskResult(config, claim);
      const next = claimObservedAppTask(config, { taskId: claim.taskId, appAgent: "sample-owner", handler: "agent:sample-owner" });
      if (next.kind !== "claimed") throw new Error("Expected revised claim");
      activeClaim = next;
    }
    const emittedBeforeReuse = emitted.length;

    expect(
      admitTaskAppDependencies({
        opts: { ...options(f, bus), persistDir },
        descriptor: {
          id: "sample",
          appDir: f.appDir,
          projectDir: f.appDir,
          agent: "sample-owner",
          app: definition(),
          reconciliationPaused: false,
          resourceStore: config.resourceStore,
        },
        claim: activeClaim,
        existingConditions: [],
        dependencies: [
          {
            id: requestId,
            appId: "evaluation",
            taskId: "review/resolved",
            input: { kind: "deep-scan", data: { reason: "restated" } },
          },
        ],
      }),
    ).toEqual([
      {
        id: `app-request:${requestId}`,
        type: "app.dependency.updated",
        subject: `id:${requestId}`,
        expected: { field: "status", equals: "done" },
        owner: "app:evaluation",
      },
    ]);
    expect(emitted).toHaveLength(emittedBeforeReuse);
  });

  it("turns a typed App dependency into deterministic input and an exact completion Condition", () => {
    const f = fixture();
    const bus = eventBus();
    const emitted: Array<Record<string, unknown>> = [];
    bus.subscribe((event) => {
      emitted.push(event as unknown as Record<string, unknown>);
      if (event.type === "app.input.requested") {
        return { accepted: true, by: "test-app-inbox", route: "direct" };
      }
    });
    const config = loadedTaskConfig(f);
    observeAppTaskIntent(config, {
      intent: {
        id: "work/cross-app",
        parentId: "operations",
        outcome: "Use one independent review",
        acceptance: ["The review result is considered"],
      },
      appAgent: "sample-owner",
    });
    const claim = claimObservedAppTask(config, {
      taskId: "work/cross-app",
      appAgent: "sample-owner",
      handler: "agent:sample-owner",
      reason: "test",
    });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    const resourceStore = config.resourceStore;
    const descriptor = {
      id: "sample",
      appDir: f.appDir,
      projectDir: f.appDir,
      agent: "sample-owner",
      app: definition(),
      reconciliationPaused: false,
      resourceStore,
    };

    const conditions = admitTaskAppDependencies({
      opts: options(f, bus),
      descriptor,
      claim,
      dependencies: [
        {
          id: "review",
          appId: "evaluation",
          taskId: "review/current",
          input: { kind: "deep-scan", data: { reason: "sample-review" } },
        },
      ],
    });
    const requested = emitted.find((event) => event.type === "app.input.requested");
    expect(requested).toMatchObject({
      source: "app-task:sample",
      owner: "app:evaluation",
      data: {
        appId: "evaluation",
        targetTaskId: "review/current",
        input: { kind: "deep-scan", data: { reason: "sample-review" } },
        source: { kind: "app", id: "sample" },
      },
    });
    const requestId = (requested?.data as { requestId?: string } | undefined)?.requestId;
    expect(requestId).toMatch(/^appdep_[a-f0-9]{24}$/);
    expect(conditions).toEqual([
      {
        id: `app-request:${requestId}`,
        type: "app.dependency.updated",
        subject: `id:${requestId}`,
        expected: { field: "status", equals: "done" },
        owner: "app:evaluation",
      },
    ]);
  });

  it("keeps the source Task runnable when its dependency is neither admitted nor durably published", () => {
    const f = fixture();
    const bus = eventBus();
    const emitted: AgentEvent[] = [];
    bus.subscribe((event) => emitted.push(event));
    const config = loadedTaskConfig(f);
    observeAppTaskIntent(config, {
      intent: {
        id: "work/unaccepted-dependency",
        parentId: "operations",
        outcome: "Obtain one accepted independent review",
        acceptance: ["The destination App accepts real work"],
      },
      appAgent: "sample-owner",
    });
    const claim = claimObservedAppTask(config, {
      taskId: "work/unaccepted-dependency",
      appAgent: "sample-owner",
      handler: "agent:sample-owner",
      reason: "test",
    });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    const resourceStore = config.resourceStore;

    expect(() =>
      admitTaskAppDependencies({
        opts: options(f, bus),
        descriptor: {
          id: "sample",
          appDir: f.appDir,
          projectDir: f.appDir,
          agent: "sample-owner",
          app: definition(),
          reconciliationPaused: false,
          resourceStore,
        },
        claim,
        dependencies: [
          {
            id: "review",
            appId: "evaluation",
            input: { kind: "deep-scan", data: { reason: "sample-review" } },
          },
        ],
      }),
    ).toThrow("was neither admitted nor durably published for App evaluation; the Task remains runnable");
    expect(emitted.some((event) => event.type === "app.input.requested")).toBe(true);
    expect(Object.keys(readTaskSnapshot(config).conditions ?? {})).toEqual([]);
  });

  it("projects the exact ordered claimed event batch into workflow context", () => {
    const f = fixture();
    const config = loadedTaskConfig(f);
    const observedAt = ["2026-08-19T00:00:01.000Z", "2026-08-19T00:00:02.000Z"];
    const intent = {
      id: "work/event-context",
      parentId: "operations",
      outcome: "Receive the exact event context",
      acceptance: ["The workflow sees the ordered events"],
      agent: "sample-owner",
    };
    observeAppTaskIntent(config, { intent, appAgent: "sample-owner" });
    const initial = claimObservedAppTask(config, {
      taskId: intent.id,
      appAgent: "sample-owner",
      handler: "workflow:sample",
      reason: "test",
    });
    if (initial.kind !== "claimed") throw new Error("expected initial claim");

    const tree = config.resourceStore.readTaskContext({ taskIds: [intent.id] });
    const resource = tree.resources?.[intent.id];
    const attempt = tree.attempts?.[initial.attemptId];
    if (!resource || !attempt) throw new Error("expected event-context resource fixture");
    const trigger = {
      taskId: intent.id,
      taskGeneration: initial.generation,
      resourceVersion: 2,
      event: { type: "sample.second", eventId: 12, data: { value: "second" } },
      events: [
        {
          event: { type: "sample.first", eventId: 11, data: { value: "first" } },
          observedAt: observedAt[0]!,
        },
        {
          event: { type: "sample.second", eventId: 12, data: { value: "second" } },
          observedAt: observedAt[1]!,
        },
      ],
      observedAt: observedAt[1]!,
    };
    attempt.metadata.resourceVersion += 1;
    attempt.state = "completed";
    resource.metadata.resourceVersion += 1;
    resource.status = {
      ...resource.status,
      phase: "pending",
      currentAttemptId: undefined,
    };
    expect(
      config.resourceStore.commit({
        fences: [
          {
            taskId: intent.id,
            resourceVersion: resource.metadata.resourceVersion - 1,
            generation: resource.metadata.generation,
            currentAttemptId: initial.attemptId,
          },
        ],
        tasks: [{ resource, trigger, ready: true }],
        attempts: [attempt],
      }),
    ).toBe(true);

    const claim = claimObservedAppTask(config, {
      taskId: intent.id,
      appAgent: "sample-owner",
      handler: "workflow:sample",
      reason: "event",
    });
    if (claim.kind !== "claimed") throw new Error("expected event claim");

    expect(projectAppTaskReconciliationEvents(claim)).toEqual({
      items: [
        {
          eventId: 11,
          observedAt: observedAt[0],
          event: { type: "sample.first", urgency: "normal", data: { value: "first" } },
        },
        {
          eventId: 12,
          observedAt: observedAt[1],
          event: { type: "sample.second", urgency: "normal", data: { value: "second" } },
        },
      ],
      throughEventId: 12,
      truncated: false,
    });
  });

  it("does not rewrite App task state for high-volume session progress", async () => {
    const f = fixture();
    const bus = eventBus();
    await installAppTaskRuntimes({
      ...options(f, bus),
      appRegistrySnapshot: {
        id: "boot:progress",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
    const config = loadedTaskConfig(f);
    observeAppTaskIntent(config, {
      intent: {
        id: "work/progress",
        parentId: "operations",
        outcome: "Process progress",
        acceptance: ["Work converges"],
        agent: "sample-owner",
      },
      appAgent: "sample-owner",
    });
    const claim = claimObservedAppTask(config, {
      taskId: "work/progress",
      appAgent: "sample-owner",
      handler: "agent:sample-owner",
      reason: "test",
    });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    expect(recordAppTaskAttemptSession(config, claim, "session-progress")).toBe(true);

    const before = config.resourceStore.revision();
    for (let index = 0; index < 100; index += 1) {
      bus.emit({
        type: "tool_call",
        sessionId: "session-progress",
        agent: "sample-owner",
        tool: "read",
        args: { index },
      });
    }
    expect(config.resourceStore.revision()).toBe(before);
  });

  it("limits successful-session recovery reads to the session's bound App", async () => {
    const f = fixture();
    const bus = eventBus();
    const persistDir = join(f.root, ".state");
    const foreignAppDir = join(f.projectsRoot, "foreign.app");
    mkdirSync(join(foreignAppDir, "agents", "foreign-owner"), { recursive: true });
    mkdirSync(join(foreignAppDir, "tasks"), { recursive: true });
    writeFileSync(
      join(foreignAppDir, "tasks", "seed.json"),
      JSON.stringify({
        root_task_id: "root",
        groups: {
          root: { id: "root", parent_id: null, state: "backlog", owner: "foreign-owner", children: [] },
        },
      }),
    );
    const foreignDefinition = defineApp({
      id: "foreign",
      version: 1,
      agent: "foreign-owner",
      inputSchema: Type.Object({}, { additionalProperties: true }),
      workspace: { kind: "local", localPath: "." },
      tasks: { subscriptions: [] },
    });
    await installAppTaskRuntimes({
      ...options(f, bus),
      persistDir,
      appRegistrySnapshot: {
        id: "boot:scoped-session-recovery",
        generation: 1,
        entries: [
          { appDir: f.appDir, definition: definition() },
          { appDir: foreignAppDir, definition: foreignDefinition },
        ],
      },
    });

    const sessionId = "session-bound-to-sample";
    writeSessionMeta(persistDir, sessionId, {
      agent: "sample-owner",
      task: [
        "Owner reconciliation",
        "## Reconciliation Task",
        "```json",
        JSON.stringify({ appId: "sample", taskId: "work/scoped", generation: 1 }),
        "```",
      ].join("\n"),
      status: "done",
      startedAt: Date.now() - 100,
      endedAt: Date.now(),
      source: "app-task-owner",
      projectId: "sample",
      kind: "call",
    });

    const foreignStatePath = join(foreignAppDir, ".state", "tasks", "state.json");
    const failures: string[] = [];
    bus.subscribe((event) => {
      if (event.type === "subscriber.failed") failures.push(String(event.data.error ?? ""));
    });
    mkdirSync(join(foreignAppDir, ".state", "tasks"), { recursive: true });
    writeFileSync(foreignStatePath, "not valid JSON");
    try {
      bus.emit({
        type: "session.end",
        agent: "sample-owner",
        sessionId,
        status: "done",
        projectId: "sample",
        data: { sessionId, agent: "sample-owner", status: "done", projectId: "sample" },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      rmSync(foreignStatePath, { force: true });
    }

    expect(failures).toEqual([]);
  });

  it("does not discover or import App definitions independently", async () => {
    const f = fixture();
    const bus = eventBus();
    writeFileSync(join(f.appDir, "app.ts"), `throw new Error("the task runtime must not import app.ts");`);

    expect(await installAppTaskRuntimes(options(f, bus))).toEqual({ installed: [] });

    const result = await installAppTaskRuntimes({
      ...options(f, bus),
      appRegistrySnapshot: {
        id: "boot:1",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
    expect(result.installed).toHaveLength(1);
    expect(result.installed[0]).toMatchObject({
      id: "sample",
      appDir: f.appDir,
      agent: "sample-owner",
    });
  });

  it("installs an activated resource-backed App without recreating state.json", async () => {
    const f = fixture();
    const bus = eventBus();
    const persistDir = join(f.root, "state");
    const sourceConfig = appTaskTestContext({
      appDir: f.appDir,
      agent: "sample-owner",
      maxConcurrent: 1,
      lifecycle: "paused",
    });
    const tree = readTaskSnapshot(sourceConfig);

    const store = AppTaskResourceStore.fromDb(getDb(persistDir), "sample");
    store.bootstrapSnapshot(tree, "test-source-revision");
    store.setProjectLifecycle("active");
    const config = appTaskContext({
      appDir: f.appDir,
      projectDir: f.appDir,
      agent: "sample-owner",
      maxConcurrent: 1,
      resourceStore: store,
    });
    observeAppTaskIntent(config, {
      intent: {
        id: "work/resource-dependency",
        parentId: "operations",
        outcome: "Read one resource-backed dependency",
        acceptance: ["Dependency reads do not parse legacy state"],
        agent: "sample-owner",
      },
      appAgent: "sample-owner",
      admissionKey: "attach:resource-dependency",
    });

    const result = await installAppTaskRuntimes({
      ...options(f, bus),
      persistDir,
      appRegistrySnapshot: {
        id: "boot:resource-store",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });

    expect(result.installed).toHaveLength(1);
    expect(result.installed[0]?.resourceStore?.isActive()).toBeTrue();
    expect(result.installed[0]?.reconciliationPaused).toBeFalse();
    expect(existsSync(projectRuntimePaths(f.appDir).taskStatePath)).toBeFalse();

    expect(
      await createAppTaskCapability({ bus }).readDependency({
        appDir: f.appDir,
        dependency: { kind: "task", id: "work/resource-dependency" },
      }),
    ).toMatchObject({
      id: "work/resource-dependency",
      status: "pending",
      outcome: "Read one resource-backed dependency",
      acceptance: ["Dependency reads do not parse legacy state"],
      conditions: [],
    });
    expect(existsSync(projectRuntimePaths(f.appDir).taskStatePath)).toBeFalse();
  });

  it("bootstraps a brand-new App directly into resource authority", async () => {
    const f = fixture();
    const bus = eventBus();
    const persistDir = join(f.root, "state");
    const statePath = projectRuntimePaths(f.appDir).taskStatePath;

    const result = await installAppTaskRuntimes({
      ...options(f, bus),
      persistDir,
      appRegistrySnapshot: {
        id: "boot:new-resource-store",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });

    const store = result.installed[0]?.resourceStore;
    expect(store?.isActive()).toBeTrue();
    expect(store?.projectLifecycle()).toBe("active");
    expect(store?.sourceRevision()).toMatch(/^seed:[0-9a-f]{64}$/);
    expect(store?.readSnapshot().root_task_id).toBe("root");
    expect(existsSync(statePath)).toBeFalse();
  });

  it("refuses historical JSON state without canonical resource authority", async () => {
    const f = fixture();
    const bus = eventBus();
    const persistDir = join(f.root, "state");
    const historicalStatePath = projectRuntimePaths(f.appDir).taskStatePath;
    mkdirSync(join(f.appDir, ".state", "tasks"), { recursive: true });
    writeFileSync(historicalStatePath, `${JSON.stringify({ project_lifecycle: "active" })}\n`);

    await expect(
      installAppTaskRuntimes({
        ...options(f, bus),
        persistDir,
        appRegistrySnapshot: {
          id: "boot:retained-legacy-store",
          generation: 1,
          entries: [{ appDir: f.appDir, definition: definition() }],
        },
      }),
    ).rejects.toThrow("unsupported historical JSON task state");
    expect(existsSync(historicalStatePath)).toBeTrue();
    expect(AppTaskResourceStore.activeFromDb(getDb(persistDir), "sample")).toBeNull();
  });

  it("refuses runtime installation when an active resource store has an unsupported schema_version", async () => {
    const f = fixture();
    const bus = eventBus();
    const persistDir = join(f.root, "state");
    await installAppTaskRuntimes({
      ...options(f, bus),
      persistDir,
      appRegistrySnapshot: {
        id: "boot:initial",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
    await closeInstalledAppTaskRuntimes(bus);
    getDb(persistDir)
      .prepare("UPDATE app_task_store_meta SET value = '3' WHERE app_id = 'sample' AND key = 'schema_version'")
      .run();

    await expect(
      installAppTaskRuntimes({
        ...options(f, bus),
        persistDir,
        appRegistrySnapshot: {
          id: "boot:unsupported-version",
          generation: 2,
          entries: [{ appDir: f.appDir, definition: definition() }],
        },
      }),
    ).rejects.toThrow("Task resource store for sample has unsupported schema_version 3 (expected 4)");
    expect(
      getDb(persistDir)
        .prepare("SELECT value FROM app_task_store_meta WHERE app_id = 'sample' AND key = 'schema_version'")
        .get(),
    ).toEqual({ value: "3" });
  });

  it("yields readiness inside one large reconciliation after claim persistence", async () => {
    const f = fixture();
    const bus = eventBus();
    bus.setPersistenceSubscriber(new DbWriter(join(f.root, "state")).handler);
    const retainedFacts = "x".repeat(4 * 1024 * 1024);
    const seed = JSON.parse(readFileSync(join(f.appDir, "tasks", "seed.json"), "utf8"));
    const sourceConfig = appTaskTestContext({
      appDir: f.appDir,
      agent: "sample-owner",
      maxConcurrent: 1,
      tree: {
        ...seed,
        cancellations: {
          historical: {
            kind: "closed",
            appId: "sample",
            taskId: "historical",
            generation: 1,
            resourceVersion: 1,
            outcome: "Preserve retained facts",
            reason: "Already completed",
            summary: "Historical receipt",
            facts: [retainedFacts],
            cancelledAt: "2026-08-19T00:00:00.000Z",
          },
        },
      },
    });
    const config = activateTaskResources(sourceConfig, join(f.root, "state"));

    let readinessTurnObserved = false;
    let ownerObservedReadinessTurn: boolean | undefined;
    let ownerCalls = 0;
    bus.subscribe((event) => {
      if (event.type !== "project.task.reconcile.started" || event.data.taskId !== "work/large-state") return;
      setTimeout(() => {
        readinessTurnObserved = true;
      }, 0);
    });

    await installAppTaskRuntimes({
      ...options(f, bus),
      manager: {
        hasAgent: () => true,
        async callAgent() {
          ownerCalls += 1;
          ownerObservedReadinessTurn = readinessTurnObserved;
          return {
            sessionId: "large-state-owner",
            status: "done",
            structuredResult: {
              state: "waiting",
              summary: "Waiting on an exact external fact",
              facts: ["large-state-owner-dispatched"],
              actions: [],
              conditions: [
                {
                  id: "large-state-proof",
                  type: "project.state",
                  subject: "project:sample",
                  expected: { field: "ready", equals: true },
                },
              ],
            },
            lastAssistantText: "Waiting on an exact external fact",
            messages: [],
            duration: "0s",
            outputDir: "",
          };
        },
      } as never,
      appRegistrySnapshot: {
        id: "boot:large-state-yield",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });

    await attachLoadedAppTask({
      bus,
      appDir: f.appDir,
      appId: "sample",
      attachment: {
        kind: "desired",
        intent: {
          id: "work/large-state",
          parentId: "operations",
          outcome: "Reconcile one task without starving readiness",
          acceptance: ["Readiness gets a turn after durable claim persistence"],
          agent: "sample-owner",
        },
      },
      idempotencyKey: "attach:large-state",
      inputContext: {
        id: "request-large-state",
        source: { kind: "human", id: "operator" },
        input: { kind: "sample", data: {} },
      },
    });

    const deadline = performance.now() + 2_000;
    while (ownerCalls === 0 && performance.now() < deadline) await Bun.sleep(5);
    expect(ownerCalls).toBe(1);
    expect(ownerObservedReadinessTurn).toBe(true);
    expect(readTaskSnapshot(config).cancellations?.historical?.facts).toEqual([retainedFacts]);
  });

  it.each([
    { name: "known before claim", late: false, recovery: "capacity" },
    { name: "shortage appears at preparation", late: true, recovery: "capacity" },
    { name: "current checkout becomes smaller", late: false, recovery: "source" },
    { name: "installed method no longer needs a checkout", late: false, recovery: "shared" },
    { name: "new input races a successful observation", late: false, recovery: "race-input" },
  ])("retains low-disk work without paid retries: $name", async ({ late, recovery }) => {
    const f = fixture();
    const bus = eventBus();
    const git = (...args: string[]) => promisify(execFile)("git", ["-C", f.appDir, ...args], { timeout: 10_000 });
    await git("init", "-b", "main");
    await git("config", "user.email", "test@example.com");
    await git("config", "user.name", "Test");
    writeFileSync(join(f.appDir, "payload.bin"), Buffer.alloc(8192));
    await git("add", ".");
    await git("commit", "-m", "workspace capacity fixture");
    let availableBytes = 0;
    let unavailable = false;
    let calls = 0;
    let samples = 0;
    let taskWorktree = true;
    const workspaces = createGitTaskWorkspaces({ availableBytes: async () => {
      if (unavailable) throw new Error("Filesystem sample unavailable");
      if (recovery === "race-input" && samples === 0) {
        recordAppTaskTrigger(loadedTaskConfig(f), "work/low-disk", { type: "fixture.more-input", eventId: 2, data: {} });
        availableBytes = Number.MAX_SAFE_INTEGER;
      }
      if (++samples === 1 && late) return Number.MAX_SAFE_INTEGER;
      return availableBytes;
    } });
    const install = () => installAppTaskRuntimes({
      ...options(f, bus), installControllers: false, workspaces,
      appRegistrySnapshot: { id: "workspace-capacity", generation: 1,
        entries: [{ appDir: f.appDir, definition: { ...definition(),
          workspace: taskWorktree ? { kind: "git", localPath: ".", branch: "main" } : { kind: "local", localPath: "." } } }] },
      executors: { verify: async () => {
        calls++;
        return { state: "converged", summary: "Verified", facts: ["test:verified"] };
      } },
    });
    await install();
    let config = loadedTaskConfig(f);
    const db = config.resourceStore.db;
    const taskId = "work/low-disk";
    admitTaskInput(config, { appId: "sample", idempotencyKey: "disk-request",
      inputContext: { id: "disk-request", source: { kind: "human", id: "operator" }, input: { kind: "sample", data: {} } },
      attachment: { kind: "desired", intent: { id: taskId, parentId: "operations", outcome: "Verify the change",
        acceptance: ["Checks pass"], executor: "verify" } } });
    const reconcile = () => reconcileLoadedAppTaskOnce({ bus, appId: "sample", taskId,
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" } });
    const attemptCount = () => db.prepare("SELECT count(*) AS n FROM app_task_attempts WHERE app_id = 'sample' AND task_id = ?").get(taskId)!.n;
    await reconcile();
    if (recovery === "race-input") {
      expect(attemptCount()).toBe(0);
      expect(calls).toBe(0);
      expect(config.resourceStore.readTrigger(taskId)?.events).toHaveLength(2);
      expect(readTaskChecks(bus).counts.stale).toBe(1);
      await reconcile();
      expect(calls).toBe(1);
      expect(config.resourceStore.readTrigger(taskId)).toBeNull();
      return;
    }
    expect(config.resourceStore.readTask(taskId)?.status.executionFailures ?? 0).toBe(0);
    expect(config.resourceStore.readTask(taskId)?.status).toMatchObject({ phase: "pending",
      workspaceConstraint: { reason: "workspace-capacity", availableBytes: 0, requiredBytes: expect.any(Number) } });
    expect(config.resourceStore.readTrigger(taskId)?.events).toHaveLength(1);
    expect(calls).toBe(0);
    expect(attemptCount()).toBe(late ? 1 : 0);
    const workload = readTaskWorkload({ taskStateConfig: config });
    expect(workload.counts).toMatchObject({ waiting: 1, runnable: 0, pendingInputTasks: 1 });
    expect(workload.examples.blockers).toContainEqual(expect.objectContaining({ taskId, kind: "workspace", reason: "workspace-capacity" }));
    expect(existsSync(join(f.root, "worktrees"))).toBe(false);
    await closeInstalledAppTaskRuntimes(bus);
    await install();
    config = loadedTaskConfig(f);
    for (let check = 0; check < 3; check++) {
      // Repeated due checks sample mechanically; they neither retry the handler nor charge.
      setSystemTime(new Date(config.resourceStore.readTask(taskId)!.status.workspaceConstraint!.retryAt));
      await reconcile();
      expect(attemptCount()).toBe(late ? 1 : 0);
    }
    const lastSample = config.resourceStore.readTask(taskId)!.status.workspaceConstraint!.observedAt;
    unavailable = true;
    setSystemTime(new Date(config.resourceStore.readTask(taskId)!.status.workspaceConstraint!.retryAt));
    await reconcile();
    expect(config.resourceStore.readTask(taskId)!.status.workspaceConstraint!.observedAt).toBe(lastSample);
    unavailable = false;
    availableBytes = Number.MAX_SAFE_INTEGER;
    if (recovery === "source") {
      availableBytes = config.resourceStore.readTask(taskId)!.status.workspaceConstraint!.requiredBytes - 8192;
      await git("rm", "payload.bin");
      await git("commit", "-m", "smaller checkout");
    }
    if (recovery === "shared") {
      taskWorktree = false;
      availableBytes = 0;
      await install();
      config = loadedTaskConfig(f);
    }
    setSystemTime(new Date(config.resourceStore.readTask(taskId)!.status.workspaceConstraint!.retryAt));
    await reconcile();
    expect(calls).toBe(1);
    expect(config.resourceStore.readTask(taskId)?.status.workspaceConstraint).toBeUndefined();
    expect(config.resourceStore.readTrigger(taskId)).toBeNull();
    expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult?.summary).toBe("Verified");
  });

  it.each([
    ...["may", "alex"].map(detached => ({ name: `${detached} detached retry`, detached,
      agent: true, git: true, branch: "main", expectedBase: "main" })),
    { name: "executor uses App branch", git: true, branch: "main", expectedBase: "main" },
    { name: "executor defaults to dev", git: true, expectedBase: "dev" },
    { name: "local executor needs no worktree", git: false },
    { name: "local executor needs no workspace backend", git: false, withoutBackend: true },
    {
      name: "direct agent acts in isolation with an unavailable origin",
      agent: true, git: true, branch: "main", missingRemote: true, localStart: true, expectedBase: "main",
    },
    {
      name: "direct agent requires a reachable origin by default",
      agent: true, git: true, branch: "main", missingRemote: true, preparationFails: true,
    },
    {
      name: "agent refresh policy does not change workflow checkout",
      workspace: "task", git: true, branch: "main", missingRemote: true, localStart: true, preparationFails: true,
    },
    {
      name: "agent does not run until its workspace backend is restored",
      agent: true,
      git: true,
      withoutBackend: true,
      preparationFails: true,
    },
    {
      name: "Git executor rejects a missing workspace backend",
      git: true,
      withoutBackend: true,
      preparationFails: true,
    },
    { name: "workflow uses App branch", git: true, branch: "main", workspace: "task", expectedBase: "main" },
    { name: "workflow defaults to dev", git: true, workspace: "task", expectedBase: "dev" },
    {
      name: "workflow overrides App branch",
      git: true,
      branch: "main",
      workspace: { kind: "task", baseBranch: "release" },
      expectedBase: "release",
    },
    { name: "shared workflow needs no worktree", git: true, branch: "main", workspace: "shared" },
    { name: "shared workflow needs no workspace backend", git: true, workspace: "shared", withoutBackend: true },
    {
      name: "task workflow rejects a missing workspace backend",
      git: true,
      workspace: "task",
      withoutBackend: true,
      preparationFails: true,
    },
    { name: "task workflow rejects a local App", git: false, workspace: "task", preparationFails: true },
    {
      name: "failed Git preparation can recover on the same Task",
      git: true,
      branch: "main",
      missingRemote: true,
      preparationFails: true,
    },
  ])("preserves workspace admission: $name", async (scenario) => {
    const f = fixture();
    const bus = eventBus();
    const agentsRoot = join(f.root, "agents");
    const workflowDir = join(agentsRoot, "sample-owner", "workflows");
    mkdirSync(workflowDir, { recursive: true });
    if (scenario.workspace) {
      writeFileSync(
        join(workflowDir, "workspace-check.ts"),
        `export const name = "workspace-check";
           export const description = "Deterministic workspace admission fixture";
           export const workspace = ${JSON.stringify(scenario.workspace)};
           export async function execute(ctx) {
             return ctx.done("Fixture workflow ran", {
               state: "converged", summary: "Fixture workflow ran", facts: [ctx.workspace.root]
             });
           }`,
      );
    }
    if (scenario.git) {
      const git = (...args: string[]) => promisify(execFile)("git", ["-C", f.appDir, ...args], { timeout: 10_000 });
      await git("init", "-b", "main");
      await git("config", "user.email", "test@example.com");
      await git("config", "user.name", "Test");
      await git("add", ".");
      await git("commit", "-m", "fixture baseline");
      await git("branch", "dev");
      await git("branch", "release");
      if (scenario.missingRemote) await git("remote", "add", "origin", join(f.root, "provider.git"));
    }

    let executorCwd: string | undefined;
    const runtimeOptions: Parameters<typeof installAppTaskRuntimes>[0] = {
      ...options(f, bus),
      ...(scenario.withoutBackend ? { workspaces: undefined } : {}),
      ...(scenario.detached === "alex" ? { workspaces: {
        ...gitTaskWorkspaces,
        async prepare(input: Parameters<typeof gitTaskWorkspaces.prepare>[0]) {
          try { return await gitTaskWorkspaces.prepare(input); }
          catch (error) {
            throw new AggregateError([error, new Error("rollback failed")], `Preparation and rollback failed: ${String(error)}`);
          }
        },
      } } : {}),
      agentsRoot,
      sharedRoot: join(f.root, "shared"),
      installControllers: false,
      ...(scenario.agent
        ? {
            agents: {
              prepare: async () => true,
              available: () => true,
              role: (agent: string) => ({ agent }),
              snapshot() { return this; },
              async execute({ attempt }: Parameters<TaskAgentRunner["execute"]>[0]) {
                executorCwd = attempt.cwd;
                if (scenario.localStart) {
                  writeFileSync(join(attempt.cwd, "probe.txt"), "owner action");
                  expect(existsSync(join(f.appDir, "probe.txt"))).toBe(false);
                  rmSync(join(attempt.cwd, "probe.txt"));
                }
                return {
                  handlerResult: {
                    state: "converged" as const,
                    summary: "Fixture executor ran",
                    facts: [attempt.cwd],
                    actions: [],
                  },
                  runId: "workspace-agent",
                };
              },
            },
          }
        : {}),
      executors: {
        reviewer: async (attempt) => {
          executorCwd = attempt.cwd;
          return { state: "converged", summary: "Fixture executor ran", facts: [attempt.cwd] };
        },
      },
      appRegistrySnapshot: {
        id: "boot:workspace-admission",
        generation: 1,
        entries: [
          {
            appDir: f.appDir,
            definition: {
              ...definition(),
              ...(scenario.localStart ? { tasks: { refreshAgentRemote: () => false } } : {}),
              workspace: scenario.git
                ? { kind: "git", localPath: ".", ...(scenario.branch ? { branch: scenario.branch } : {}) }
                : { kind: "local", localPath: "." },
            },
          },
        ],
      },
    };
    await installAppTaskRuntimes(runtimeOptions);
    const config = loadedTaskConfig(f);
    const taskId = `work/${scenario.detached ?? "workspace-admission"}`;
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: {
        id: taskId,
        parentId: "operations",
        outcome: "Execute through the selected workspace",
        acceptance: ["Selected handler ran in the correct workspace"],
        agent: "sample-owner",
        ...(scenario.workspace ? { workflow: "workspace-check" } : scenario.agent ? {} : { executor: "reviewer" }),
      },
    });
    setSystemTime(new Date());
    const reconcile = () => reconcileLoadedAppTaskOnce({
      bus,
      appId: "sample",
      taskId,
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
    });
    if (scenario.detached) {
      const { metadata } = await gitTaskWorkspaces.prepare({ repoDir: f.appDir,
        workspaceRoot: join(f.root, "worktrees", "sample"), taskId, generation: 1, baseBranch: "main" });
      const git = (...args: string[]) => promisify(execFile)("git", ["-C", metadata.path, ...args], { timeout: 10_000 });
      await git("switch", "--detach");
      await git("branch", "-d", metadata.branch);
      await reconcile();
      const failed = config.resourceStore.readTask(taskId)!;
      expect(executorCwd).toBeUndefined();
      expect(failed.status.summary).toContain(metadata.branch);
      expect(failed.status).toMatchObject({ phase: "attention", retryExhausted: { failures: 1 } });
      expect(failed.status.executionRetryAt).toBeUndefined();
      await reconcile();
      expect(Object.keys(readTaskSnapshot(config).attempts ?? {})).toHaveLength(1);
      await git("switch", "-c", metadata.branch);
      retryFailedAppTask(config, { appId: "sample", taskId, expectedGeneration: failed.metadata.generation,
        expectedResourceVersion: failed.metadata.resourceVersion });
    }
    await reconcile();
    const tree = readTaskSnapshot(config);
    if (scenario.preparationFails) {
      expect(tree.resources?.[taskId]?.status).toMatchObject({
        phase: "pending",
        executionFailures: 1,
        executionRetryAt: expect.any(Number),
      });
      expect(config.resourceStore.isCancelled(taskId)).toBe(false);
      expect(Object.values(tree.attempts ?? {})).toEqual([
        expect.objectContaining({
          state: "failed",
          failureReason: "WorkspacePreparationFailed",
          summary: expect.stringContaining(
            scenario.missingRemote
              ? "git ls-remote"
              : scenario.withoutBackend
                ? "Task workspace backend is not installed"
                : "requires a task worktree but app workspace is not Git",
          ),
        }),
      ]);
      await reconcileLoadedAppTaskOnce({
        bus,
        appId: "sample",
        taskId,
        dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
      });
      expect(Object.keys(readTaskSnapshot(config).attempts ?? {})).toHaveLength(1);
      expect(executorCwd).toBeUndefined();
      expect(existsSync(join(f.root, "worktrees"))).toBe(false);
      if (scenario.withoutBackend) {
        // Restore composition; the persisted retry deadline is enough.
        const { workspaces: _missing, ...restored } = runtimeOptions;
        await installAppTaskRuntimes(restored);
        setSystemTime(new Date(config.resourceStore.readTask(taskId)!.status.executionRetryAt!));
        await reconcileLoadedAppTaskOnce({
          bus,
          appId: "sample",
          taskId,
          dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
        });
        const recovered = readTaskSnapshot(config);
        expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult?.summary).toBe(
          scenario.workspace ? "Fixture workflow ran" : "Fixture executor ran",
        );
        expect(Object.keys(recovered.attempts ?? {})).toHaveLength(2);
      }
      if (scenario.missingRemote) {
        const git = (...args: string[]) => promisify(execFile)("git", args, { timeout: 10_000 });
        const privateRefs = () => git("-C", f.appDir, "for-each-ref", "--format=%(refname)", "refs/may/workspaces/");
        expect((await privateRefs()).stdout.trim()).toBe("");
        await git("init", "--bare", join(f.root, "provider.git"));
        await git("-C", f.appDir, "push", "origin", "main");
        // Repair the prerequisite, then let the same Task retry when due.
        setSystemTime(new Date(config.resourceStore.readTask(taskId)!.status.executionRetryAt!));
        await reconcileLoadedAppTaskOnce({
          bus,
          appId: "sample",
          taskId,
          dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
        });
        const recovered = readTaskSnapshot(config);
        expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult?.summary).toBe(
          scenario.workspace ? "Fixture workflow ran" : "Fixture executor ran",
        );
        expect(Object.keys(recovered.attempts ?? {})).toHaveLength(2);
        if (scenario.workspace) {
          const attempt = readAcceptedRuntimeAttempt(config, taskId)!;
          expect(attempt.acceptedResult?.facts).toContain(attempt.workspace!.path);
        } else expect(executorCwd).toBeDefined();
        expect((await privateRefs()).stdout.trim()).toBe("");
      }
      return;
    }
    const attempt = readAcceptedRuntimeAttempt(config, taskId)!;
    expect(attempt.acceptedResult).toMatchObject({
      state: "converged",
      summary: scenario.workspace ? "Fixture workflow ran" : "Fixture executor ran",
    });
    expect(tree.resources?.[taskId]?.status.phase).toBe("converged");
    expect(config.resourceStore.isCancelled(taskId)).toBe(false);
    expect(config.resourceStore.listRecoveryCandidates().items).toEqual([]);
    if (scenario.expectedBase) {
      expect(attempt.workspace).toMatchObject({
        kind: "task-worktree",
        baseRef: scenario.expectedBase,
        disposition: "removed",
      });
      expect(attempt.workspace?.path).not.toBe(f.appDir);
      expect(attempt.acceptedResult?.facts).toContain(attempt.workspace!.path);
      if (!scenario.workspace) expect(executorCwd).toBe(attempt.workspace!.path);
      expect(existsSync(attempt.workspace!.path)).toBe(false);
    } else {
      expect(attempt.workspace).toBeUndefined();
      expect(attempt.acceptedResult?.facts).toContain(f.appDir);
      expect(existsSync(join(f.root, "worktrees"))).toBe(false);
    }
  });

  it.each(["waiting", "converged"] as const)(
    "retains %s output when new facts arrive during a worktree attempt",
    async (state) => {
      const f = fixture();
      const bus = eventBus();
      const git = (...args: string[]) => promisify(execFile)("git", ["-C", f.appDir, ...args], { timeout: 10_000 });
      await git("init", "-b", "main");
      await git("config", "user.email", "test@example.com");
      await git("config", "user.name", "Test");
      await git("add", ".");
      await git("commit", "-m", "fixture baseline");
      const taskId = "work/facts-during-attempt";
      const condition = {
        id: "run:42", type: "sample.run.finished", subject: "run:42",
        expected: { field: "status", equals: "done" }, owner: "app:sample",
      };
      let config: AppTaskContext;
      let calls = 0;
      let retainedPath = "";
      await installAppTaskRuntimes({
        ...options(f, bus), installControllers: false,
        executors: {
          worker: async (attempt) => {
            calls++;
            if (calls === 1) {
              retainedPath = attempt.cwd;
              recordAppTaskTrigger(config, taskId, {
                type: "sample.review.changed", eventId: 101, data: { comment: "Please check cleanup" },
              });
            } else {
              expect(attempt.cwd).toBe(retainedPath);
              expect(config.resourceStore.readTask(taskId)?.status.result).toEqual({ runId: 42, head: "abc" });
              expect(attempt.events.items.some((item) => item.eventId === 101)).toBeTrue();
            }
            return {
              state: calls === 1 ? state : "waiting", summary: "Observed exact-head run 42",
              result: { runId: 42, head: "abc" }, facts: ["run:42/head:abc"],
              ...(calls > 1 || state === "waiting" ? { conditions: [condition] } : {}),
            };
          },
        },
        appRegistrySnapshot: {
          id: "boot:facts-during-attempt", generation: 1,
          entries: [{ appDir: f.appDir, definition: {
            ...definition(), workspace: { kind: "git", localPath: ".", branch: "main" },
          } }],
        },
      });
      config = loadedTaskConfig(f);
      observeAppTaskIntent(config, { appAgent: "sample-owner", intent: {
        id: taskId, parentId: "operations", outcome: "Reevaluate without repeating completed work",
        acceptance: ["Current facts reviewed"], agent: "sample-owner", executor: "worker",
      } });
      const run = () => reconcileLoadedAppTaskOnce({ bus, appId: "sample", taskId,
        dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" } });
      await run();
      const tree = readTaskSnapshot(config);
      expect(tree.resources?.[taskId]?.status.result).toEqual({ runId: 42, head: "abc" });
      expect(tree.resources?.[taskId]?.status.facts).toEqual(["run:42/head:abc"]);
      expect(tree.taskTriggers?.[taskId]?.events?.map((entry) => entry.event.eventId)).toEqual([101]);
      expect(Object.values(tree.attempts ?? {})[0]?.state).toBe("completed");
      expect(existsSync(retainedPath)).toBeTrue();
      if (state === "waiting") expect(tree.conditions?.[condition.id]?.spec.subject).toBe("run:42");
      await run();
      expect(calls).toBe(2);
      expect(config.resourceStore.readTask(taskId)?.status.phase).toBe("waiting");
      await run();
      expect(calls).toBe(2); // An unchanged open wait is not another attempt.
    },
  );

  it.each(["fact", "intent", "action", "persistent"] as const)("rechecks persistence after a concurrent %s without repeating execution", async (change) => {
    const f = fixture();
    const bus = eventBus();
    let calls = 0;
    let readyToSettle = false;
    await installAppTaskRuntimes({
      ...options(f, bus), installControllers: false,
      executors: {
        worker: async () => {
          calls++;
          readyToSettle = true;
          return { state: "waiting", summary: "Recorded run 42", result: { runId: 42 },
            ...(change === "action" ? { actions: [{ kind: "unblock-task" as const, taskId: "work/persistence-target",
              expectedGeneration: 1, reason: "Reconsider current facts" }] } : {}),
            facts: ["run:42"], conditions: [{ id: "run:42", type: "sample.run.done", subject: "run:42",
              expected: "done", owner: "app:sample" }] };
        },
      },
      appRegistrySnapshot: { id: "boot:persistence-contention", generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }] },
    });
    const config = loadedTaskConfig(f);
    const taskId = "work/persistence-contention";
    observeAppTaskIntent(config, { appAgent: "sample-owner", creator: { appId: "sample", taskId }, intent: {
      id: "work/persistence-target", parentId: "operations", outcome: "Original assignment",
      acceptance: ["Reviewed"], executor: "worker",
    } });
    const target = config.resourceStore.readTask("work/persistence-target")!;
    expect(config.resourceStore.commit({
      fences: [{ taskId: target.metadata.id, resourceVersion: target.metadata.resourceVersion }],
      tasks: [{ resource: {
        ...target, metadata: { ...target.metadata, resourceVersion: target.metadata.resourceVersion + 1 },
        status: { ...target.status, phase: "waiting" },
      }, ready: false }],
    })).toBe(true);
    const taskIntent = { id: taskId, parentId: "operations", outcome: "Retain completed work",
      acceptance: ["Current outcome"], agent: "sample-owner", executor: "worker" };
    observeAppTaskIntent(config, { appAgent: "sample-owner", intent: taskIntent });
    const store = AppTaskResourceStore.prototype;
    const commit = store.commit;
    let injected = false;
    let saveAttempts = 0;
    store.commit = function (mutation) {
      if (mutation.tasks?.some((write) => write.resource.metadata.id === taskId && write.resource.status.result?.runId === 42)) {
        saveAttempts++;
        if (change === "persistent") { injected = true; return false; }
      }
      return commit.call(this, mutation);
    };
    const db = config.resourceStore.db;
    const exec = db.exec;
    db.exec = function (sql) {
      // Another writer commits before this transaction acquires SQLite's write lock.
      // Injecting inside commit on the same connection would correctly roll back with it.
      if (!injected && readyToSettle && change !== "persistent" && sql === "BEGIN IMMEDIATE") {
        injected = true;
        if (change === "fact" || change === "action") recordAppTaskTrigger(config, taskId, { type: "sample.changed", eventId: 101 });
        else observeAppTaskIntent(config, { appAgent: "sample-owner", intent: { ...taskIntent, outcome: "Replacement intent" } });
      }
      return exec.call(this, sql);
    };
    try {
      await reconcileLoadedAppTaskOnce({ bus, appId: "sample", taskId,
        dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" } });
    } finally {
      store.commit = commit;
      db.exec = exec;
    }
    expect(injected).toBeTrue();
    expect(calls).toBe(1);
    const tree = readTaskSnapshot(config);
    if (change === "fact" || change === "action") {
      expect(tree.resources?.[taskId]?.status.result).toEqual({ runId: 42 });
      expect(tree.conditions?.["run:42"]?.spec.subject).toBe("run:42");
      expect(tree.taskTriggers?.[taskId]?.events?.map((row) => row.event.eventId)).toEqual([101]);
      expect(Object.values(tree.attempts ?? {})[0]?.state).toBe("completed");
      expect(saveAttempts).toBe(1);
      if (change === "action") expect(tree.resources?.["work/persistence-target"]?.status.phase).toBe("pending");
    } else if (change === "intent") {
      expect(tree.resources?.[taskId]?.metadata.generation).toBe(2);
      expect(tree.resources?.[taskId]?.spec.outcome).toBe("Replacement intent");
      expect(tree.resources?.[taskId]?.status.result).toBeUndefined();
    } else {
      expect(tree.resources?.[taskId]?.status.result).toBeUndefined();
      expect(tree.resources?.["work/persistence-target"]?.spec.outcome).toBe("Original assignment");
      expect(tree.resources?.["work/persistence-target"]?.metadata.generation).toBe(1);
      expect(Object.values(tree.attempts ?? {})[0]?.state).toBe("interrupted");
      expect(saveAttempts).toBe(2);
    }
  });

  it("does not create task worktrees while startup installs and recovers work", async () => {
    const f = fixture();
    const bus = eventBus();
    const persistDir = join(f.root, ".state");
    execFileSync("git", ["init", "-b", "main", f.appDir], { stdio: "ignore" });
    execFileSync("git", ["-C", f.appDir, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", f.appDir, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", f.appDir, "add", "."]);
    execFileSync("git", ["-C", f.appDir, "commit", "-m", "baseline"], { stdio: "ignore" });

    const sourceConfig = appTaskTestContext({
      appDir: f.appDir,
      agent: "sample-owner",
      maxConcurrent: 1,
    });
    const config = activateTaskResources(sourceConfig, persistDir);
    observeAppTaskIntent(config, {
      intent: {
        id: "work/retry-workspace",
        parentId: "operations",
        outcome: "Retry a task workspace only after startup is ready",
        acceptance: ["No task worktree exists before explicit recovery"],
        agent: "sample-owner",
        executor: "codex",
      },
      appAgent: "sample-owner",
    });
    const claim = claimObservedAppTask(config, {
      taskId: "work/retry-workspace",
      appAgent: "sample-owner",
      handler: "executor:codex",
      reason: "test",
    });
    if (claim.kind !== "claimed") throw new Error("expected workspace claim");
    failAppTaskAttempt(config, claim, "workspace preparation failed", {
      facts: [],
      reason: "WorkspacePreparationFailed",
    });
    let openControllerGate = () => {};
    const controllerGate = new Promise<void>((resolve) => {
      openControllerGate = resolve;
    });
    const worktreeRoot = join(f.root, "worktrees", "sample");
    await installAppTaskRuntimes(
      {
        ...options(f, bus),
        persistDir,
        startAfter: controllerGate,
        appRegistrySnapshot: {
          id: "boot:deferred-recovery",
          generation: 1,
          entries: [
            {
              appDir: f.appDir,
              definition: {
                ...definition(),
                workspace: { kind: "git", localPath: ".", branch: "main" },
              },
            },
          ],
        },
      },
      { deferRecovery: true },
    );

    expect(existsSync(worktreeRoot)).toBe(false);
    expect(readTaskSnapshot(config).resources?.["work/retry-workspace"]?.status.phase).toBe("pending");

    await recoverInstalledAppTasks(bus);

    expect(existsSync(worktreeRoot)).toBe(false);
    expect(readTaskSnapshot(config).resources?.["work/retry-workspace"]?.status).toMatchObject({
      phase: "pending",
      observedGeneration: 1,
    });
    openControllerGate();
    await closeInstalledAppTaskRuntimes(bus);
  });

  it("releases a fresh previous-runtime attempt and requeues it through bounded task capacity", async () => {
    const f = fixture();
    const bus = eventBus();
    const persistDir = join(f.root, ".state");
    const runtimeOptions = {
      ...options(f, bus),
      persistDir,
      manager: { hasAgent: () => true, hasActiveSession: () => false } as never,
      appRegistrySnapshot: {
        id: "boot:fresh-session",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    };
    const config = loadedTaskConfig(f, persistDir);
    observeAppTaskIntent(config, {
      intent: {
        id: "work/resumable",
        parentId: "operations",
        outcome: "Resume exact task session",
        acceptance: ["Session is fenced once"],
        agent: "sample-owner",
      },
      appAgent: "sample-owner",
    });
    const claim = claimObservedAppTask(config, {
      taskId: "work/resumable",
      appAgent: "sample-owner",
      handler: "agent:sample-owner",
      reason: "test",
    });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    expect(recordAppTaskAttemptSession(config, claim, "session-resumable")).toBe(true);
    mutateRuntimeAttemptFixture(config, claim.taskId, claim.attemptId, (attempt) => {
      if (!attempt.lease) throw new Error("expected leased attempt");
      attempt.runtimeId = "previous-runtime";
      attempt.lease.runtimeId = "previous-runtime";
    });
    writeSessionMeta(persistDir, "session-resumable", {
      agent: "sample-owner",
      task: "resume",
      status: "running",
      startedAt: Date.now(),
      source: "app-task-owner",
      projectId: "sample",
      recoveryOwner: "app-task-reconciler",
      kind: "call",
      taskBinding: {
        appId: "sample",
        taskId: claim.taskId,
        generation: claim.generation,
        attemptId: claim.attemptId,
      },
    });

    const recovered = await installAppTaskRuntimes(runtimeOptions, { includeFreshLeases: true });

    expect(recovered.installed).toHaveLength(1);
    expect(readTaskSnapshot(config).resources?.["work/resumable"]?.status).toMatchObject({
      phase: "pending",
      observedGeneration: 0,
    });
    expect(readSessionMeta(persistDir, "session-resumable")?.status).toBe("interrupted");
  });

  it("drains an orphaned setsid owner's exact process group before replacement recovery", async () => {
    const f = fixture();
    const bus = eventBus();
    const persistDir = join(f.root, ".state");
    const config = loadedTaskConfig(f, persistDir);
    const intent = {
      id: "work/orphan-owner",
      parentId: "operations",
      outcome: "Recover orphan agent session",
      acceptance: ["Replacement ownership cannot overlap stale process mutation"],
      agent: "sample-owner",
    };
    observeAppTaskIntent(config, { intent, appAgent: "sample-owner" });
    const claim = claimObservedAppTask(config, {
      taskId: intent.id,
      appAgent: "sample-owner",
      handler: "agent:sample-owner",
      reason: "test",
    });
    if (claim.kind !== "claimed") throw new Error("expected orphan agent claim");
    expect(recordAppTaskAttemptSession(config, claim, "owner-old")).toBe(true);
    mutateRuntimeAttemptFixture(config, claim.taskId, claim.attemptId, (attempt) => {
      if (!attempt.lease) throw new Error("expected leased orphan agent attempt");
      attempt.runtimeId = "previous-runtime";
      attempt.lease.runtimeId = "previous-runtime";
      attempt.lease.expiresAt = new Date(Date.now() - 1_000).toISOString();
    });
    writeSessionMeta(persistDir, "owner-old", {
      agent: "sample-owner",
      task: "Recover orphan agent session",
      status: "running",
      startedAt: Date.now() - 60_000,
      source: "app-task-owner",
      projectId: "sample",
      recoveryOwner: "app-task-reconciler",
      kind: "call",
      taskBinding: {
        appId: "sample",
        taskId: claim.taskId,
        generation: claim.generation,
        attemptId: claim.attemptId,
      },
    });

    const staleMutation = join(f.root, "superseded-owner-mutation");
    const stalePgidPath = join(f.root, "superseded-owner-pgid");
    const staleCommand = `trap '' TERM; sleep 3; printf stale > ${JSON.stringify(staleMutation)}; sleep 30`;
    const externalReaper = spawn(
      "/usr/bin/python3",
      [
        "-c",
        [
          "import os, sys",
          "pid = os.fork()",
          "if pid == 0:",
          "    os.setsid()",
          "    with open(sys.argv[2], 'w') as pgid_file:",
          "        pgid_file.write(f'{os.getpid()}\\n')",
          "    os.execl('/bin/bash', 'bash', '-c', sys.argv[1])",
          "os.waitpid(pid, 0)",
        ].join("\n"),
        staleCommand,
        stalePgidPath,
      ],
      { stdio: "ignore" },
    );
    const externalReaperExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      externalReaper.once("exit", (code, signal) => resolve({ code, signal }));
    });
    const stalePgidDeadline = performance.now() + 2_000;
    let stalePgid = 0;
    while (stalePgid <= 0 && performance.now() < stalePgidDeadline) {
      if (existsSync(stalePgidPath)) stalePgid = Number(readFileSync(stalePgidPath, "utf8").trim());
      if (stalePgid <= 0) await Bun.sleep(5);
    }
    expect(stalePgid).toBeGreaterThan(0);
    expect(
      Number(execFileSync("ps", ["-o", "pgid=", "-p", String(externalReaper.pid)], { encoding: "utf8" }).trim()),
    ).not.toBe(stalePgid);
    addSessionBashProcessGroup(persistDir, "owner-old", stalePgid);
    expect(readSessionBashProcessGroups(persistDir, "owner-old")).toEqual([stalePgid]);
    execFileSync("git", ["init", "-b", "main", f.root], { stdio: "ignore" });
    let replacementCalls = 0;
    let preReplacementState:
      | { groupDead: boolean; pgids: number[]; mutated: boolean; sessionStatus?: string; resultPersisted: boolean }
      | undefined;
    try {
      await installAppTaskRuntimes({
        ...options(f, bus),
        persistDir,
        manager: {
          hasAgent: () => true,
          hasActiveSession: () => false,
          cancel: () => {
            throw new Error("startup recovery should drain the persisted agent session directly");
          },
          async callAgent() {
            let groupDead = true;
            for (const entry of readdirSync("/proc")) {
              if (!/^\d+$/.test(entry)) continue;
              try {
                const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
                const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
                if (Number(fields[2]) === stalePgid && fields[0] !== "Z") {
                  groupDead = false;
                  break;
                }
              } catch {
                // A process may exit while /proc is being scanned.
              }
            }
            preReplacementState = {
              groupDead,
              pgids: readSessionBashProcessGroups(persistDir, "owner-old"),
              mutated: existsSync(staleMutation),
              sessionStatus: readSessionMeta(persistDir, "owner-old")?.status,
              resultPersisted: existsSync(join(persistDir, "sessions", "owner-old", "result.json")),
            };
            replacementCalls += 1;
            return {
              sessionId: "owner-replacement",
              status: "done",
              structuredResult: {
                state: "converged",
                summary: "replacement owner completed",
                facts: ["replacement terminal result"],
                actions: [],
              },
              lastAssistantText: "replacement owner completed",
              messages: [],
              duration: "0s",
              outputDir: "",
            };
          },
        } as never,
        appRegistrySnapshot: {
          id: "boot:orphan-owner",
          generation: 1,
          entries: [{ appDir: f.appDir, definition: definition() }],
        },
      });

      const replacementDeadline = performance.now() + 2_000;
      while (replacementCalls === 0 && performance.now() < replacementDeadline) await Bun.sleep(5);
      expect(replacementCalls).toBe(1);
      expect(preReplacementState).toEqual({
        groupDead: true,
        pgids: [],
        mutated: false,
        sessionStatus: "interrupted",
        resultPersisted: true,
      });

      const resultDeadline = performance.now() + 2_000;
      while (!readAcceptedRuntimeAttempt(config, intent.id)?.acceptedResult && performance.now() < resultDeadline)
        await Bun.sleep(5);
      const terminalResult = JSON.stringify(readAcceptedRuntimeAttempt(config, intent.id)?.acceptedResult);
      expect(terminalResult).not.toBeUndefined();
      expect(await externalReaperExit).toEqual({ code: 0, signal: null });
      await Bun.sleep(700);
      expect(existsSync(staleMutation)).toBe(false);
      expect(JSON.stringify(readAcceptedRuntimeAttempt(config, intent.id)?.acceptedResult)).toBe(terminalResult);
    } finally {
      try {
        process.kill(-stalePgid, "SIGKILL");
      } catch {
        // Recovery already drained the exact orphaned group.
      }
      externalReaper.kill("SIGKILL");
    }
  });

  it("fails startup recovery closed when a durable owner process group cannot be confirmed drained", async () => {
    const f = fixture();
    const bus = eventBus();
    const persistDir = join(f.root, ".state");
    const config = loadedTaskConfig(f, persistDir);
    const intent = {
      id: "work/undrained-owner",
      parentId: "operations",
      outcome: "Do not overlap an undrained owner",
      acceptance: ["Recovery remains fenced until exact process-group exit is confirmed"],
      agent: "sample-owner",
    };
    observeAppTaskIntent(config, { intent, appAgent: "sample-owner" });
    const claim = claimObservedAppTask(config, {
      taskId: intent.id,
      appAgent: "sample-owner",
      handler: "agent:sample-owner",
      reason: "test",
    });
    if (claim.kind !== "claimed") throw new Error("expected undrained agent claim");
    expect(recordAppTaskAttemptSession(config, claim, "owner-undrained")).toBe(true);
    mutateRuntimeAttemptFixture(config, claim.taskId, claim.attemptId, (attempt) => {
      if (!attempt.lease) throw new Error("expected leased undrained attempt");
      attempt.runtimeId = "previous-runtime";
      attempt.lease.runtimeId = "previous-runtime";
      attempt.lease.expiresAt = new Date(Date.now() - 1_000).toISOString();
    });
    writeSessionMeta(persistDir, "owner-undrained", {
      agent: "sample-owner",
      task: "Do not overlap an undrained owner",
      status: "running",
      startedAt: Date.now() - 60_000,
      source: "app-task-owner",
      projectId: "sample",
      recoveryOwner: "app-task-reconciler",
      kind: "call",
      taskBinding: { appId: "sample", taskId: claim.taskId, generation: claim.generation, attemptId: claim.attemptId },
    });
    addSessionBashProcessGroup(persistDir, "owner-undrained", 424_242);
    execFileSync("git", ["init", "-b", "main", f.root], { stdio: "ignore" });
    let replacementCalls = 0;
    let sessionEndEvents = 0;
    bus.subscribe((event) => {
      if (event.type === "session.end" && event.sessionId === "owner-undrained") sessionEndEvents += 1;
    });
    await expect(
      installAppTaskRuntimes({
        ...options(f, bus),
        persistDir,
        drainPersistedBashProcessGroups: () => false,
        manager: {
          hasAgent: () => true,
          hasActiveSession: () => false,
          cancel: () => undefined,
          async callAgent() {
            replacementCalls += 1;
            throw new Error("replacement must remain fenced");
          },
        } as never,
        appRegistrySnapshot: {
          id: "boot:undrained-owner",
          generation: 1,
          entries: [{ appDir: f.appDir, definition: definition() }],
        },
      }),
    ).rejects.toThrow("did not exit after bounded SIGTERM/SIGKILL drain");

    expect(replacementCalls).toBe(0);
    expect(sessionEndEvents).toBe(0);
    expect(readSessionMeta(persistDir, "owner-undrained")?.status).toBe("running");
    expect(existsSync(join(persistDir, "sessions", "owner-undrained", "result.json"))).toBe(false);
    expect(readSessionBashProcessGroups(persistDir, "owner-undrained")).toEqual([424_242]);
    const afterRecovery = readTaskSnapshot(config);
    expect(afterRecovery.resources?.[intent.id]?.status.phase).toBe("running");
    expect(afterRecovery.resources?.[intent.id]?.status.currentAttemptId).toBe(claim.attemptId);
  });

  it("admits desired attachments and resolved events through the one loaded generation", async () => {
    const f = fixture();
    const bus = eventBus();
    bus.setPersistenceSubscriber(new DbWriter(join(f.root, "state")).handler);
    await installAppTaskRuntimes({
      ...options(f, bus),
      appRegistrySnapshot: {
        id: "boot:1",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
    const request: Readonly<AppInputContext> = {
      id: "request-1",
      source: { kind: "human", id: "operator" },
      input: { kind: "sample", data: {} },
    };
    const attached = await attachLoadedAppTask({
      bus,
      appDir: f.appDir,
      appId: "sample",
      attachment: {
        kind: "desired",
        intent: {
          id: "work/attached",
          parentId: "operations",
          outcome: "Process attached work",
          acceptance: ["Work converges"],
          agent: "sample-owner",
        },
      },
      idempotencyKey: "attach:request-1",
      inputContext: request,
    });
    expect(attached.taskId).toBe("work/attached");
    expect(
      readLoadedAppTaskView({
        bus,
        appDir: f.appDir,
        taskId: "work/attached",
      }),
    ).toMatchObject({ id: "work/attached", status: "pending" });

    const attachment = definition().task!({ id: "event", source: { kind: "system", id: "event:1" },
      input: definition().subscriptions![0]!.toInput({type:"sample.work",data:{itemId:"event"}})! });
    if (attachment.kind !== "desired") throw new Error("Expected desired Task");
    const intent = { ...attachment.intent, id: "work/event" };
    expect(
      admitLoadedCanonicalAppTaskEvent({
        bus,
        appId: "sample",
        event: {
          type: "sample.work",
          source: "test",
          owner: "agent:sample-owner",
          data: { itemId: "event" },
        },
        intent,
      }),
    ).toMatchObject({ accepted: true, route: "direct" });
    expect(
      readLoadedAppTaskView({
        bus,
        appDir: f.appDir,
        taskId: "work/event",
      }),
    ).toMatchObject({ id: "work/event", status: "pending" });
  });

  it("discards a post-claim superseded attempt without a handler failure or retry loop", async () => {
    const f = fixture();
    const bus = eventBus();
    bus.setPersistenceSubscriber(new DbWriter(join(f.root, "state")).handler);
    const failures: AgentEvent[] = [];
    const staleDispositions: AgentEvent[] = [];
    let superseded = false;
    let executorCalls = 0;

    bus.subscribe((event) => {
      if (event.type === "handler.failed") failures.push(event);
      if (event.type === "project.task.reconciled" && event.data.disposition === "stale") {
        staleDispositions.push(event);
      }
      if (
        !superseded &&
        event.type === "project.task.reconcile.started" &&
        event.data.taskId === "work/post-claim-superseded"
      ) {
        superseded = true;
        attachLoadedAppTask({
          bus,
          appDir: f.appDir,
          appId: "sample",
          attachment: {
            kind: "desired",
            intent: {
              id: "work/post-claim-superseded",
              parentId: "operations",
              outcome: "Run only the replacement generation",
              acceptance: ["The replacement executor returns once"],
              agent: "sample-owner",
              executor: "race-proof",
            },
          },
          idempotencyKey: "attach:post-claim-superseded:replacement",
          inputContext: {
            id: "request-post-claim-superseded-replacement",
            source: { kind: "human", id: "operator" },
            input: { kind: "test", data: {} },
          },
        });
      }
    });

    await installAppTaskRuntimes({
      ...options(f, bus),
      executors: {
        "race-proof": async () => {
          executorCalls += 1;
          return {
            state: "converged",
            summary: "The replacement generation completed",
            facts: ["test:post-claim-superseded"],
          };
        },
      },
      appRegistrySnapshot: {
        id: "boot:post-claim-superseded",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });

    attachLoadedAppTask({
      bus,
      appDir: f.appDir,
      appId: "sample",
      attachment: {
        kind: "desired",
        intent: {
          id: "work/post-claim-superseded",
          parentId: "operations",
          outcome: "Run the original generation",
          acceptance: ["The original executor returns"],
          agent: "sample-owner",
          executor: "race-proof",
        },
      },
      idempotencyKey: "attach:post-claim-superseded:original",
      inputContext: {
        id: "request-post-claim-superseded-original",
        source: { kind: "human", id: "operator" },
        input: { kind: "test", data: {} },
      },
    });

    const config = loadedTaskConfig(f);
    const deadline = performance.now() + 2_000;
    while (!readAcceptedRuntimeAttempt(config, "work/post-claim-superseded")?.acceptedResult && performance.now() < deadline) {
      await Bun.sleep(5);
    }

    expect(superseded).toBeTrue();
    expect(executorCalls).toBe(1);
    expect(failures).toEqual([]);
    expect(staleDispositions).toHaveLength(1);
    expect(staleDispositions[0]?.data).toMatchObject({
      taskId: "work/post-claim-superseded",
      generation: 1,
      disposition: "stale",
      staleRecovery: "released",
    });
    expect(readAcceptedRuntimeAttempt(config, "work/post-claim-superseded")).toMatchObject({
      taskGeneration: 2,
      acceptedResult: { summary: "The replacement generation completed" },
    });
  });

  it.each(["executor", "tasks tool"] as const)(
    "runs three explicitly scheduled reviews without self-published clock echoes through %s",
    async (publisher) => {
      setSystemTime(Date.now());
      const f = fixture();
      const bus = eventBus();
      const writer = new DbWriter(join(f.root, "state"));
      bus.setPersistenceSubscriber(writer.handler);
      bus.setDeliveryRecorder(writer.recordDelivery);
      const taskId = "work/periodic-review";
      const facts: number[] = [];
      let calls = 0;
      const { installed } = await installCoreTaskRuntimes({
        ...options(f, bus),
        installControllers: false,
        executors: {
          reviewer: async (attempt) => {
            calls += 1;
            const count = Number(attempt.previousAttempt?.acceptedResult?.result?.count ?? 0) + 1;
            expect(calls).toBe(count);
            if (count > 1) {
              const liveEvents: unknown[] = [];
              const unsubscribe = attempt.onEvent((event) => liveEvents.push(event));
              const notified = new Promise<void>((resolve) => {
                const stop = bus.listen(
                  () => {
                    stop();
                    resolve();
                  },
                  { types: ["time.reached"] },
                );
              });
              const wait = attempt.waits.open[0]!;
              expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(wait.subject.slice(5)));
              const event = {
                type: "time.reached",
                target:
                  publisher === "tasks tool"
                    ? { appId: "", project: "sample.app", taskId: ` ${taskId} ` }
                    : { appId: "sample", taskId },
                data: { time: wait.subject.slice(5), state: true },
              };
              const localKey = `observed:${wait.conditionId}`;
              facts.push((await attempt.publish(localKey, event)).eventId);
              await notified;
              unsubscribe();
              expect(liveEvents).toEqual([]);
            }
            return count === 3
              ? {
                  state: "converged",
                  summary: "Three reviews complete",
                  facts: ["fixture:reviewed"],
                  result: { count },
                }
              : {
                  state: "waiting",
                  summary: "Review complete; next review pending",
                  reviewAt: Date.now() + 60_000,
                  facts: ["fixture:reviewed"],
                  result: { count },
                  conditions: [
                    {
                      id: `review-${count + 1}`,
                      type: "time.reached",
                      subject: `time:${new Date(Date.now() + 60_000).toISOString()}`,
                      expected: true,
                      owner: "app:sample",
                    },
                  ],
                };
          },
        },
        appRegistrySnapshot: {
          id: "self-clock",
          generation: 1,
          entries: [{ appDir: f.appDir, definition: definition() }],
        },
      });
      bus.subscribeDurableRoute((event) => {
        if (event.type !== "time.reached") return;
        return admitStandaloneCanonicalAppTaskEvent({
          descriptor: installed[0]!,
          event,
          intent: null,
          targetedTaskId: taskId,
          conditionTaskIds: [taskId],
        }).delivery;
      });
      const config = loadedTaskConfig(f);
      observeAppTaskIntent(config, {
        appAgent: "sample-owner",
        intent: {
          id: taskId,
          parentId: "operations",
          outcome: "Three periodic reviews",
          acceptance: ["Three reviews and no echo attempts"],
          executor: "reviewer",
        },
      });
      const run = () =>
        reconcileLoadedAppTaskOnce({
          bus,
          appId: "sample",
          taskId,
          dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
        });
      for (let count = 1; count <= 3; count += 1) {
        await run();
        expect(calls).toBe(count);
        expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult).toMatchObject({
          state: count === 3 ? "converged" : "waiting",
          result: { count },
          ...(count > 1 ? { acceptedLiveEventIds: [facts[count - 2]] } : {}),
        });
        expect(config.resourceStore.readTrigger(taskId)).toBeNull();
        if (count > 1) {
          const eventId = facts[count - 2]!;
          const event = loadPersistedEvent(getDb(join(f.root, "state")), eventId, join(f.root, "state"))!;
          bus.redeliverPersisted(event, eventId);
          expect(config.resourceStore.readTrigger(taskId)).toBeNull();
        }
        await run(); // No pending input may immediately start an echo attempt.
        expect(calls).toBe(count);
        if (count < 3) setSystemTime(Date.now() + 60_001);
      }
      expect(config.resourceStore.readTask(taskId)?.status).toMatchObject({
        phase: "converged",
        conditionIds: [],
      });
      expect(facts).toHaveLength(2);
      setSystemTime(Date.now() + 120_000);
      await recoverInstalledAppTasks(bus);
      await run();
      expect(calls).toBe(3);
    },
  );

  it.each([false, true])("live apply preserves input until incorporated (%s)", async (incorporated) => {
    const f = fixture();
    const bus = eventBus();
    const persistDir = join(f.root, "state");
    const writer = new DbWriter(persistDir);
    bus.setPersistenceSubscriber(writer.handler);
    bus.setDeliveryRecorder(writer.recordDelivery);
    const taskId = "work/live-apply";
    const request = { id: "review", appId: "sample", input: { kind: "review", data: { current: true } } };
    const app = defineApp({
      ...definition(),
      task: () => ({ kind: "desired", intent: {
        id: "work/reviewer", parentId: "operations", outcome: "Review the change",
        acceptance: ["Return review"], executor: "worker",
      } }),
    });
    let ready = () => {};
    const listening = new Promise<void>((resolve) => { ready = resolve; });
    let release = () => {};
    let fail = (_error: unknown) => {};
    const finished = new Promise<void>((resolve, reject) => { release = resolve; fail = reject; });
    const { installed } = await installCoreTaskRuntimes({
      ...options(f, bus),
      installControllers: false,
      executors: {
        worker: async (attempt) => {
          attempt.onEvent((_event, accept) => {
            void (async () => {
              const deadline = performance.now() + 2_000;
              while (!loadedTaskConfig(f).resourceStore.readTrigger(taskId) && performance.now() < deadline)
                await Bun.sleep(5);
              const receipt = await attempt.apply({ requests: [request], conditions: [{ requestId: "review" }] });
              expect(listAppInboxItems(getDb(persistDir))).toHaveLength(1);
              if (incorporated) accept();
              expect(await attempt.apply({ requests: [request], conditions: [{ requestId: "review" }] }))
                .toEqual(receipt);

            })().then(release, fail);
          });
          ready();
          await finished;
          return { state: "waiting", summary: "Review remains outstanding", facts: [] };
        },
      },
      appRegistrySnapshot: {
        id: "live-apply", generation: 1,
        entries: [{ appDir: f.appDir, definition: app }],
      },
    });
    bus.subscribeDurableRoute((event) => {
      if (event.type !== "review.feedback") return;
      return admitStandaloneCanonicalAppTaskEvent({
        descriptor: installed[0]!, event, intent: null, targetedTaskId: taskId,
      }).delivery;
    });
    const config = loadedTaskConfig(f);
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: { id: taskId, parentId: "operations", outcome: "Apply reviewed input", acceptance: ["Review retained"], executor: "worker" },
    });
    const run = reconcileLoadedAppTaskOnce({
      bus, appId: "sample", taskId,
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
    });
    await listening;
    bus.emit({
      type: "review.feedback", source: "human", owner: "agent:sample-owner",
      target: { appId: "sample", taskId }, data: { verdict: "continue" },
    } as AgentEvent);
    await run;
    expect(listAppInboxItems(getDb(persistDir))).toEqual([
      expect.objectContaining({ appId: "sample", status: "pending", input: request.input }),
    ]);
    expect(config.resourceStore.readTask(taskId)?.status).toMatchObject({
      phase: incorporated ? "waiting" : "pending", conditionIds: [expect.stringContaining("app-request:")],
    });
    expect(config.resourceStore.readTrigger(taskId) === null).toBe(incorporated);
  });

  it("admits a request after self-publication through the executor surface", async () => {
      const f = fixture();
      const bus = eventBus();
      const persistDir = join(f.root, "state");
      const writer = new DbWriter(persistDir);
      bus.setPersistenceSubscriber(writer.handler);
      bus.setDeliveryRecorder(writer.recordDelivery);
      const taskId = "work/publish-then-apply";
      const request = { id: "review", appId: "sample", input: { kind: "review", data: { current: true } } };
      const app = defineApp({
        ...definition(),
        task: () => ({ kind: "desired", intent: {
          id: "work/reviewer", parentId: "operations", outcome: "Review the change",
          acceptance: ["Return review"], executor: "worker",
        } }),
      });
      let receipt: unknown;
      await installCoreTaskRuntimes({
        ...options(f, bus),
        installControllers: false,
        executors: {
          worker: async (attempt) => {
            await attempt.publish("finding", {
              type: "review.finding",
              target: { appId: "sample", taskId },
              data: { current: true },
            });
            receipt = await attempt.apply({ requests: [request], conditions: [{ requestId: "review" }] });
            return { state: "waiting", summary: "Review remains outstanding", facts: [] };
          },
        },
        appRegistrySnapshot: {
          id: "publish-then-apply",
          generation: 1,
          entries: [{ appDir: f.appDir, definition: app }],
        },
      });
      const config = loadedTaskConfig(f);
      observeAppTaskIntent(config, {
        appAgent: "sample-owner",
        intent: {
          id: taskId,
          parentId: "operations",
          outcome: "Publish and request review",
          acceptance: ["Review request retained"],
          executor: "worker",
        },
      });
      await reconcileLoadedAppTaskOnce({
        bus,
        appId: "sample",
        taskId,
        dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
      });
      expect(receipt).toMatchObject({ requests: [{ id: "review" }], conditionIds: [expect.any(String)] });
      expect(listAppInboxItems(getDb(persistDir))).toHaveLength(1);
      expect(config.resourceStore.readTask(taskId)?.status).toMatchObject({
        phase: "waiting", conditionIds: [expect.stringContaining("app-request:")],
      });
    },
  );

  it("admits the first broadcast Condition fact and retains its identity through settlement", async () => {
    const f = fixture();
    const bus = eventBus();
    const writer = new DbWriter(join(f.root, "state"));
    bus.setPersistenceSubscriber(writer.handler);
    bus.setDeliveryRecorder(writer.recordDelivery);
    const taskId = "work/broadcast-condition";
    let calls = 0;
    const { installed } = await installCoreTaskRuntimes({
      ...options(f, bus),
      installControllers: false,
      executors: {
        receiver: async () => {
          calls += 1;
          return calls === 1
            ? {
                state: "waiting",
                summary: "Await pipeline completion",
                facts: [],
                conditions: [
                  {
                    id: "pipeline",
                    type: "pipeline-run.state",
                    subject: "pipeline-run:42",
                    expected: "completed",
                    owner: "app:sample",
                  },
                ],
              }
            : { state: "converged", summary: "Pipeline observed", facts: ["fixture:pipeline-42"] };
        },
      },
      appRegistrySnapshot: {
        id: "broadcast-condition",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
    const config = loadedTaskConfig(f);
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: {
        id: taskId,
        parentId: "operations",
        outcome: "Observe pipeline completion",
        acceptance: ["Pipeline completed"],
        executor: "receiver",
      },
    });
    const receivedBefore: boolean[] = [];
    bus.subscribeDurableRoute((event) => {
      if (event.type !== "pipeline-run.state") return;
      const eventId = event[EVENT_ROW_ID];
      expect(eventId).toBeGreaterThan(0);
      expect((event as unknown as Record<string, unknown>).eventId).toBeUndefined();
      receivedBefore.push(config.resourceStore.hasTaskEvent(taskId, { eventId }));
      return admitStandaloneCanonicalAppTaskEvent({
        descriptor: installed[0]!,
        event,
        intent: null,
        conditionTaskIds: [taskId],
      }).delivery;
    });
    const run = () =>
      reconcileLoadedAppTaskOnce({
        bus,
        appId: "sample",
        taskId,
        dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
      });
    await run();
    expect(calls).toBe(1);
    expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult).toMatchObject({
      state: "waiting",
      summary: "Await pipeline completion",
    });
    expect(config.resourceStore.readTrigger(taskId)).toBeNull();
    const event = bus.emit({
      type: "pipeline-run.state",
      source: "fixture",
      owner: "app:sample",
      data: { pipelineRunId: "42", state: "completed" },
    } as AgentEvent);
    const eventId = event[EVENT_ROW_ID]!;
    expect(receivedBefore).toEqual([false]); // No exact target: Condition admission creates the first receipt.
    expect(config.resourceStore.readTrigger(taskId)?.events?.map(({ event }) => event.eventId)).toEqual([eventId]);
    bus.redeliverPersisted(event, eventId);
    expect(config.resourceStore.readTrigger(taskId)?.events).toHaveLength(1);
    await run();
    expect(calls).toBe(2);
    expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult?.summary).toBe("Pipeline observed");
    bus.redeliverPersisted(event, eventId);
    expect(receivedBefore).toEqual([false, true, true]);
    expect(config.resourceStore.readTrigger(taskId)).toBeNull();
    await run();
    expect(calls).toBe(2);
  });

  it("keeps late repeated worker publications consumed after child settlement", async () => {
    const f = fixture();
    const bus = eventBus();
    const writer = new DbWriter(join(f.root, "state"));
    bus.setPersistenceSubscriber(writer.handler);
    bus.setDeliveryRecorder(writer.recordDelivery);
    const taskId = "work/worker-publication";
    const { installed } = await installCoreTaskRuntimes({
      ...options(f, bus),
      installControllers: false,
      appRegistrySnapshot: {
        id: "delayed-worker-parent",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
    const config = loadedTaskConfig(f);
    for (const id of [taskId, "work/peer"])
      observeAppTaskIntent(config, {
        appAgent: "sample-owner",
        intent: {
          id,
          parentId: "operations",
          executor: "publisher",
          outcome: "Publish feedback",
          acceptance: ["Publication is retained without an echo"],
        },
      });
    const settledAtRelay: boolean[] = [];
    const woken: string[][] = [];
    bus.subscribeDurableRoute((event) => {
      if (event.type !== "sample.observed") return;
      expect(event[EVENT_ROW_ID]).toBeGreaterThan(0);
      expect((event as unknown as Record<string, unknown>).eventId).toBeUndefined();
      settledAtRelay.push(
        readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult?.summary === "Worker settled before relay",
      );
      const admitted = admitStandaloneCanonicalAppTaskEvent({
        descriptor: installed[0]!,
        event,
        intent: null,
        targetedTaskId: String((event as AgentEvent & { target: { taskId: string } }).target.taskId),
      });
      woken.push(admitted.taskIds);
      return admitted.delivery;
    });
    const execute = createTaskAttemptProcessExecutor({
      bus,
      timeoutMs: 10_000,
      spawnWorker: () =>
        spawn(
          process.execPath,
          [
            fileURLToPath(new URL("../../../../test/integration/fixtures/task-publication-worker.ts", import.meta.url)),
            f.root,
            taskId,
          ],
          { stdio: ["ignore", "ignore", "inherit", "ipc"], serialization: "json" },
        ),
    });
    await execute({
      appId: "sample",
      taskId,
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
    });
    expect(settledAtRelay).toEqual([true, true, true, true]);
    expect(woken).toEqual([[], [], ["work/peer"], ["work/peer"]]);
    expect(config.resourceStore.readTrigger(taskId)).toBeNull();
    expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult?.acceptedLiveEventIds).toHaveLength(1);
    expect(config.resourceStore.readTrigger("work/peer")?.events).toHaveLength(1);
    expect(claimObservedAppTask(config, { taskId, appAgent: "sample-owner", handler: "executor:publisher" }).kind).toBe(
      "completed",
    );
  }, 20_000);

  it.each(
    ["during execution", "after acceptance", "after restart"].flatMap((phase) =>
      ["exact", "intent"].map((route) => ({ phase, route })),
    ),
  )(
    "ignores duplicate Task feedback $phase through $route admission and preserves new input",
    async ({ phase, route }) => {
      const f = fixture();
      const persistDir = join(f.root, "state");
      const taskId = "work/duplicate-feedback";
      let bus = eventBus();
      let first: AgentEvent & { [EVENT_ROW_ID]?: number };
      let calls = 0;
      const install = async () => {
        const writer = new DbWriter(persistDir);
        bus.setPersistenceSubscriber(writer.handler);
        bus.setDeliveryRecorder(writer.recordDelivery);
        const { installed } = await installCoreTaskRuntimes({
          ...options(f, bus),
          installControllers: false,
          executors: {
            receiver: async (attempt) => {
              calls += 1;
              if (phase === "during execution") {
                const live: number[][] = [[], []];
                for (const seen of live)
                  attempt.onEvent((event, accept) => {
                    seen.push(Number(event.data.revision));
                    accept();
                  });
                const relay = async (event: AgentEvent, eventId: number) => {
                  const delivered = new Promise<void>((resolve) => {
                    const stop = bus.listen(
                      () => {
                        stop();
                        resolve();
                      },
                      { types: ["sample.observed"] },
                    );
                  });
                  bus.fanoutPersisted({ ...event }, eventId);
                  await delivered;
                };
                await relay(first, first[EVENT_ROW_ID]!);
                expect(live).toEqual([[], []]); // Already in the claimed input batch.
                expect(loadedTaskConfig(f).resourceStore.readTrigger(taskId)).toBeNull();
                if (calls === 1 && route === "exact") {
                  const fresh = bus.emit({
                    type: "sample.observed",
                    source: "fixture",
                    owner: "app:sample",
                    target: { appId: "sample", taskId },
                    data: { revision: 1.5 },
                  } as AgentEvent);
                  await relay(fresh, fresh[EVENT_ROW_ID]!);
                  expect(live).toEqual([[1.5], [1.5]]);
                }
              }
              return { state: "converged", summary: "Feedback handled", facts: ["fixture:handled"] };
            },
          },
          appRegistrySnapshot: {
            id: "duplicate-feedback",
            generation: 1,
            entries: [{ appDir: f.appDir, definition: definition() }],
          },
        });
        bus.subscribeDurableRoute((event) => {
          if (event.type !== "sample.observed") return;
          return admitStandaloneCanonicalAppTaskEvent({
            descriptor: installed[0]!,
            event,
            ...(route === "exact"
              ? { intent: null, targetedTaskId: taskId }
              : {
                  intent: {
                    id: taskId,
                    parentId: "operations",
                    outcome: `Handle revision ${event.data.revision}`,
                    acceptance: ["Handle each input once"],
                    executor: "receiver",
                  },
                }),
          }).delivery;
        });
      };
      await install();
      observeAppTaskIntent(loadedTaskConfig(f), {
        appAgent: "sample-owner",
        intent: {
          id: taskId,
          parentId: "operations",
          outcome: "Handle feedback",
          acceptance: ["Handle each input once"],
          executor: "receiver",
        },
      });
      first = bus.emit({
        type: "sample.observed",
        source: "fixture",
        owner: "app:sample",
        target: { appId: "sample", taskId },
        data: { revision: 1 },
      } as AgentEvent);
      bus.redeliverPersisted(first, first[EVENT_ROW_ID]!); // Repeat before claim.
      expect(loadedTaskConfig(f).resourceStore.readTrigger(taskId)?.events).toHaveLength(1);
      const run = () =>
        reconcileLoadedAppTaskOnce({
          bus,
          appId: "sample",
          taskId,
          dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
        });
      await run();
      expect(readAcceptedRuntimeAttempt(loadedTaskConfig(f), taskId)?.acceptedResult?.summary).toBe("Feedback handled");
      if (phase === "after restart") {
        await closeInstalledAppTaskRuntimes(bus);
        closeDb(persistDir);
        bus = eventBus();
        await install();
      }
      bus.redeliverPersisted(first, first[EVENT_ROW_ID]!);
      expect(loadedTaskConfig(f).resourceStore.readTrigger(taskId)).toBeNull();
      await run();
      expect(calls).toBe(1);
      const changed = bus.emit({
        type: "sample.observed",
        source: "fixture",
        owner: "app:sample",
        target: { appId: "sample", taskId },
        data: { revision: 2 },
      } as AgentEvent);
      bus.redeliverPersisted(first, first[EVENT_ROW_ID]!); // An older repeat cannot replace new input.
      expect(
        loadedTaskConfig(f)
          .resourceStore.readTrigger(taskId)
          ?.events?.map(({ event }) => event.eventId),
      ).toEqual([changed[EVENT_ROW_ID]]);
      await run();
      expect(calls).toBe(2);
      expect(loadedTaskConfig(f).resourceStore.readTrigger(taskId)).toBeNull();
      if (route === "intent")
        expect(loadedTaskConfig(f).resourceStore.readTask(taskId)?.spec.outcome).toBe("Handle revision 2");
    },
  );

  it.each(["execution failure", "invalid result", "external input", "superseded"] as const)(
    "preserves other consumers and recovery after self-publication with %s",
    async (scenario) => {
      setSystemTime(Date.now());
      const f = fixture();
      const persistDir = join(f.root, "state");
      let bus = eventBus();
      let calls = 0;
      let ownFact = 0;
      let otherFact = 0;
      let externalFact = 0;
      const taskId = "work/publisher";
      const peerId = "work/consumer";
      const intent = {
        id: taskId,
        parentId: "operations",
        outcome: "Publish a fact",
        acceptance: ["Use current facts"],
        executor: "reviewer",
      };
      const install = async () => {
        const writer = new DbWriter(persistDir);
        bus.setPersistenceSubscriber(writer.handler);
        bus.setDeliveryRecorder(writer.recordDelivery);
        const { installed } = await installCoreTaskRuntimes({
          ...options(f, bus),
          installControllers: false,
          executors: {
            reviewer: async (attempt) => {
              calls += 1;
              if (calls > 1) {
                const ids = attempt.events.items.map(({ eventId }) => eventId);
                if (scenario === "superseded") expect(attempt.task.generation).toBe(2);
                else expect(ids).toContain(scenario === "external input" ? externalFact : ownFact);
                return {
                  state: "converged",
                  summary: "Recovered original work",
                  facts: ["fixture:verified"],
                };
              }
              ownFact = (
                await attempt.publish("own-fact", {
                  type: "sample.observed",
                  target: { appId: "sample", taskId },
                  data: { state: true },
                })
              ).eventId;
              otherFact = (
                await attempt.publish("other-fact", {
                  type: "sample.observed",
                  target: { appId: "sample", taskId: peerId },
                  data: { state: true },
                })
              ).eventId;
              if (scenario === "execution failure") throw new Error("Interrupted after publication");
              if (scenario === "invalid result") return { state: "invalid" } as never;
              if (scenario === "external input") {
                // Public producer metadata must never acknowledge new input.
                externalFact = Number(
                  bus.emit({
                    type: "sample.observed",
                    source: "app-task:sample",
                    owner: "app:sample",
                    target: { appId: "sample", taskId },
                    data: {
                      state: false,
                      emission: {
                        appId: "sample",
                        taskId,
                        generation: attempt.task.generation,
                        localKey: "fake",
                      },
                      attemptId: attempt.attemptId,
                    },
                  } as AgentEvent)[EVENT_ROW_ID],
                );
              } else {
                observeAppTaskIntent(loadedTaskConfig(f), {
                  appAgent: "sample-owner",
                  intent: { ...intent, outcome: "Publish and verify the revised outcome" },
                });
              }
              return { state: "converged", summary: "First result", facts: ["fixture:published"] };
            },
          },
          appRegistrySnapshot: {
            id: "publication-recovery",
            generation: 1,
            entries: [{ appDir: f.appDir, definition: definition() }],
          },
        });
        bus.subscribeDurableRoute((event) => {
          if (event.type !== "sample.observed") return;
          return admitStandaloneCanonicalAppTaskEvent({
            descriptor: installed[0]!,
            event,
            intent: null,
            targetedTaskId: String((event as AgentEvent & { target: { taskId: string } }).target.taskId),
          }).delivery;
        });
      };
      await install();
      let config = loadedTaskConfig(f);
      observeAppTaskIntent(config, { appAgent: "sample-owner", intent });
      observeAppTaskIntent(config, { appAgent: "sample-owner", intent: { ...intent, id: peerId } });
      const run = () =>
        reconcileLoadedAppTaskOnce({
          bus,
          appId: "sample",
          taskId,
          dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
        });
      await run();
      expect(calls).toBe(1);
      if (scenario === "external input")
        expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult?.summary).toBe("First result");
      else expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult).toBeUndefined();
      expect(config.resourceStore.readTrigger(peerId)?.event.eventId).toBe(otherFact);
      const pending = config.resourceStore.readTrigger(taskId);
      if (scenario === "superseded") {
        expect(config.resourceStore.readTask(taskId)?.metadata.generation).toBe(2);
      } else {
        expect(pending?.events?.map(({ event }) => event.eventId)).toContain(
          scenario === "external input" ? externalFact : ownFact,
        );
        if (scenario === "external input")
          expect(pending?.events?.map(({ event }) => event.eventId)).not.toContain(ownFact);
      }
      const retryAt = config.resourceStore.readTask(taskId)?.status.executionRetryAt;
      await closeInstalledAppTaskRuntimes(bus);
      closeDb(persistDir);
      bus = eventBus();
      await install();
      config = loadedTaskConfig(f);
      if (retryAt) setSystemTime(retryAt);
      await run();
      expect(calls).toBe(2);
      expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult?.summary).toBe("Recovered original work");
      expect(config.resourceStore.readTrigger(taskId)).toBeNull();
      expect(config.resourceStore.readTrigger(peerId)?.event.eventId).toBe(otherFact);
      expect(
        getDb(persistDir).prepare("SELECT id FROM events WHERE event_type = 'sample.observed'").all(),
      ).toHaveLength(scenario === "external input" ? 3 : 2);
    },
  );

  it("atomically consumes live input incorporated by a registered executor", async () => {
    const f = fixture();
    const bus = eventBus();
    let nextEventId = 1;
    bus.setPersistenceSubscriber((event) => {
      Object.defineProperty(event, EVENT_ROW_ID, { value: nextEventId++, configurable: true });
    });
    const published: AgentEvent[] = [];
    bus.subscribe((event) => {
      if (event.type === "sample.progress") published.push(event);
    });
    let calls = 0;
    let sawLiveFeedback = false;
    let secondListenerSawFeedback = false;
    let wakeFirstAttempt = () => {};
    const firstAttemptReady = new Promise<void>((resolve) => {
      wakeFirstAttempt = resolve;
    });

    await installAppTaskRuntimes({
      ...options(f, bus),
      agents: createTaskAgentRunner(
        { manager: { hasAgent: () => true } as never },
        new Map([
          [
            "sample-owner",
            {
              name: "sample-owner",
              description: "Sample owner",
              domain: "sample",
              systemPrompt: "Use the immutable sample owner role.",
              tools: [],
              model: {},
            } as never,
          ],
        ]),
      ),
      executors: {
        reviewer: async (attempt) => {
          calls += 1;
          expect(attempt.appId).toBe("sample");
          expect(attempt.task.id).toBe("work/registered-executor");
          expect(attempt.cwd).toBe(f.appDir);
          expect(attempt.role).toEqual({
            agent: "sample-owner",
            instructions: "Use the immutable sample owner role.",
          });
          expect(attempt.declaredOutputPaths).toEqual([]);
          expect(attempt.children).toEqual({ live: [], completed: [] });
          expect(attempt.waits).toMatchObject({ open: [] });
          expect(attempt.resultSchema).toEqual(structuredClone(taskAgentResultSchema));
          expect(
            await attempt.publish(`pass-${calls}`, {
              type: "sample.progress",
              data: { pass: calls },
            }),
          ).toMatchObject({ eventId: expect.any(Number) });
          if (calls === 1) {
            await new Promise<void>((resolve) => {
              const unsubscribe = attempt.onEvent((event, accept) => {
                if (event.type !== "sample.feedback") return;
                sawLiveFeedback = true;
                accept();
                unsubscribe();
                resolve();
              });
              attempt.onEvent((event) => {
                if (event.type === "sample.feedback") secondListenerSawFeedback = true;
              });
              wakeFirstAttempt();
            });
          } else {
            expect(attempt.events.items.some((item) => item.event.type === "sample.feedback")).toBeTrue();
          }
          return {
            state: "converged",
            summary: "Registered executor completed the Task",
            facts: [`test:reviewer:${calls}`],
          };
        },
      },
      appRegistrySnapshot: {
        id: "boot:registered-executor",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });

    await attachLoadedAppTask({
      bus,
      appDir: f.appDir,
      appId: "sample",
      attachment: {
        kind: "desired",
        intent: {
          id: "work/registered-executor",
          parentId: "operations",
          outcome: "Run one replaceable executor",
          acceptance: ["The registered executor returns facts"],
          agent: "sample-owner",
          executor: "reviewer",
        },
      },
      idempotencyKey: "attach:registered-executor",
      inputContext: {
        id: "request-registered-executor",
        source: { kind: "human", id: "operator" },
        input: { kind: "sample", data: {} },
      },
    });

    await firstAttemptReady;
    const feedback = {
      type: "sample.feedback",
      source: "human",
      owner: "agent:sample-owner",
      target: { appId: "sample", taskId: "work/registered-executor" },
      data: { instruction: "include this review" },
    } as AgentEvent;
    bus.emit(feedback);

    const deadline = performance.now() + 2_000;
    while (readLoadedAppTaskView({ bus, appDir: f.appDir, taskId: "work/registered-executor" })?.status !== "idle" && performance.now() < deadline) {
      await Bun.sleep(5);
    }
    expect(calls).toBe(1);
    expect(sawLiveFeedback).toBeTrue();
    expect(secondListenerSawFeedback).toBeTrue();
    expect(published).toHaveLength(1);
    expect(readLoadedAppTaskView({ bus, appDir: f.appDir, taskId: "work/registered-executor" })).toMatchObject({
      status: "idle",
      executor: "reviewer",
      summary: "Registered executor completed the Task",
      facts: ["test:reviewer:1"],
    });
  });

  it("retries a restored executor through durable eligibility while independent Tasks keep working", async () => {
    const f = fixture();
    const bus = eventBus();
    bus.setPersistenceSubscriber(new DbWriter(join(f.root, "state")).handler);
    const calls: string[] = [];
    const startedAt = new Map<string, number>();
    const execute: TaskExecutor = async (attempt) => {
      calls.push(attempt.task.id);
      startedAt.set(attempt.task.id, Date.now());
      return { state: "converged", summary: "Verified by fixture executor", facts: ["test:executor-restored"] };
    };
    const runtimeOptions = options(f, bus);
    let generation = 0;
    const install = (available: boolean) => installAppTaskRuntimes({
      ...runtimeOptions, executors: { other: execute, ...(available ? { reviewer: execute } : {}) },
      appRegistrySnapshot: { id: `boot:executor-recovery:${++generation}`, generation,
        entries: [{ appDir: f.appDir, definition: definition() }] },
    });
    const attach = (id: string, executor = "reviewer") => attachLoadedAppTask({
      bus, appDir: f.appDir, appId: "sample",
      attachment: { kind: "desired", intent: { id, parentId: "operations", outcome: `Verify ${id}`,
        acceptance: ["Verified"], executor } },
      idempotencyKey: `attach:${id}`, inputContext: { id: `request:${id}`, source: { kind: "human", id: "operator" },
        input: { kind: "test", data: {} } },
    });
    const accepted = (taskId: string) => readLoadedAppTaskInputResult({ bus, appDir: f.appDir, taskId, admissionKey: `attach:${taskId}` });
    const until = async (condition: () => boolean) => {
      const deadline = performance.now() + 3_000;
      while (!condition() && performance.now() < deadline) await Bun.sleep(5);
      expect(condition()).toBeTrue();
    };

    await install(true);
    const store = loadedTaskConfig(f).resourceStore;
    attach("work/completed");
    await until(() => accepted("work/completed")?.state === "converged");
    const completed = accepted("work/completed");

    await install(false);
    attach("work/missing");
    let retryAt = 0;
    await until(() => {
      const deadline = store.readTask("work/missing")?.status.executionRetryAt;
      if (deadline) retryAt = deadline;
      return Boolean(deadline);
    });
    const failure = Object.values(store.readTaskContext({ taskIds: ["work/missing"] }).attempts ?? {})
      .find((attempt) => attempt.failureReason === "HandlerUnavailable")!;
    expect(failure).toMatchObject({ handler: "executor:reviewer", state: "failed" });
    expect(accepted("work/missing")).toBeNull();
    attach("work/independent", "other");
    await until(() => accepted("work/independent")?.state === "converged");
    expect(calls).not.toContain("work/missing");
    expect(Date.now()).toBeLessThan(retryAt);
    await install(true);
    retryAt = makeTaskRetryDue(store, "work/missing");
    await recoverInstalledAppTasks(bus);
    await until(() => accepted("work/missing")?.state === "converged");
    expect(startedAt.get("work/missing")).toBeGreaterThanOrEqual(retryAt);
    expect(store.readAttempt(failure.metadata.id)).toEqual(failure);
    expect(store.readTask("work/missing")?.metadata.generation).toBe(failure.taskGeneration);
    expect(store.readCancellation("work/missing")).toBeNull();
    expect(store.nextDueAt()).toBeNull();
    expect(store.listRecoveryCandidates().items).toEqual([]);
    await recoverInstalledAppTasks(bus);
    await install(true);
    expect(calls).toEqual(["work/completed", "work/independent", "work/missing"]);
    expect(accepted("work/completed")).toEqual(completed);
  });

  it("keeps inherited helper context separate from the attempt owner session and lease", async () => {
    const f = fixture();
    const bus = eventBus();
    const interruptions: string[] = [];
    const workflowHelperProcessed = Promise.withResolvers<void>();
    await installCoreTaskRuntimes(
      {
        ...options(f, bus),
        sessions: {
          isLive: () => false,
          lastActivityAt: () => null,
          workflowInterrupted: () => false,
          read: (id) => {
            if (id === "workflow-helper-checkpoint") workflowHelperProcessed.resolve();
            return null;
          },
          interrupt: (sessionId, _reason, taskId) => {
            interruptions.push(`${sessionId}:${taskId}`);
            return true;
          },
        },
        installControllers: false,
        appRegistrySnapshot: {
          id: "helper-session-ownership",
          generation: 1,
          entries: [{ appDir: f.appDir, definition: definition() }],
        },
      },
      { deferRecovery: true },
    );
    const config = loadedTaskConfig(f);
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: {
        id: "work/helper-owner",
        parentId: "operations",
        outcome: "Keep helper context separate from execution ownership",
        acceptance: ["The owner lease remains exact"],
      },
    });
    const claim = claimObservedAppTask(config, {
      taskId: "work/helper-owner",
      appAgent: "sample-owner",
      handler: "agent:sample-owner",
    });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    expect(recordAppTaskAttemptSession(config, claim, "owner-session")).toBeTrue();
    const before = config.resourceStore.readAttempt(claim.attemptId);

    const emitStart = (sessionId: string, attemptId: unknown, parentSessionId?: string, workflowRunId?: string) =>
      bus.emit({
        type: "session.start",
        owner: "agent:sample-owner",
        data: {
          sessionId,
          agent: "sample-owner",
          task: "bounded task session",
          trigger: "test",
          firedAt: Date.now(),
          ...(parentSessionId ? { parentSessionId } : {}),
          ...(workflowRunId ? { workflowRunId } : {}),
          taskBinding: {
            appId: "sample",
            taskId: claim.taskId,
            generation: claim.generation,
            attemptId,
          },
        },
      } as AgentEvent);

    emitStart("helper-session", claim.attemptId, "owner-session");
    await Bun.sleep(10);
    const afterHelper = config.resourceStore.readAttempt(claim.attemptId);
    expect(afterHelper?.sessionId).toBe("owner-session");
    expect(afterHelper?.lease).toEqual(before?.lease);

    // A code workflow has no parent agent session. Its first prompt helper is
    // still a contribution to that workflow, not the owning Task execution.
    emitStart("workflow-helper-without-agent-parent", claim.attemptId, undefined, "wr_current");
    // Both notices go through the same App listener's FIFO. Wait for its
    // following read rather than checking before async session routing runs.
    bus.emit({ type: "session.end", owner: "agent:sample-owner", data: {
      sessionId: "workflow-helper-checkpoint", agent: "sample-owner", status: "done",
      outcome: "done", summary: "Session routing checkpoint", durationMs: 0,
    } });
    await workflowHelperProcessed.promise;
    expect(config.resourceStore.readAttempt(claim.attemptId)).toEqual(afterHelper);

    emitStart("next-workflow-session", claim.attemptId);
    await Bun.sleep(10);
    const afterSequential = config.resourceStore.readAttempt(claim.attemptId);
    expect(afterSequential?.sessionId).toBe("next-workflow-session");

    emitStart("stale-attempt-session", "different-attempt-same-generation");
    await Bun.sleep(10);
    const afterStale = config.resourceStore.readAttempt(claim.attemptId);
    expect(afterStale?.sessionId).toBe("next-workflow-session");
    expect(afterStale?.lease).toEqual(afterSequential?.lease);
    expect(interruptions).toEqual([`stale-attempt-session:${claim.taskId}`]);

    bus.emit({
      type: "session.start",
      owner: "agent:sample-owner",
      data: {
        sessionId: "legacy-missing-attempt-session",
        agent: "sample-owner",
        task: "bounded task session",
        trigger: "test",
        firedAt: Date.now(),
        taskBinding: { appId: "sample", taskId: claim.taskId, generation: claim.generation },
      },
    } as AgentEvent);
    await Bun.sleep(10);
    expect(config.resourceStore.readAttempt(claim.attemptId)).toEqual(afterStale);
    expect(interruptions).toEqual([
      `stale-attempt-session:${claim.taskId}`,
      `legacy-missing-attempt-session:${claim.taskId}`,
    ]);

    emitStart("malformed-attempt-session", "   ");
    await Bun.sleep(10);
    expect(config.resourceStore.readAttempt(claim.attemptId)).toEqual(afterStale);
    expect(interruptions).toEqual([
      `stale-attempt-session:${claim.taskId}`,
      `legacy-missing-attempt-session:${claim.taskId}`,
    ]);
  });

  it.each(["reload", "close and reinstall", "rejected reload"] as const)(
    "uses current session adapters after %s without adding another listener",
    async (replacement) => {
      const f = fixture();
      const bus = eventBus();
      const calls: string[] = [];
      const publications: number[] = [];
      let handled = () => {};
      const sessions = (name: string): TaskSessionRecovery => ({
        isLive: () => false,
        lastActivityAt: () => null,
        workflowInterrupted: () => false,
        read(sessionId) {
          calls.push(`${name}:read:${sessionId}`);
          handled();
          return null;
        },
        interrupt(sessionId, _reason, taskId) {
          calls.push(`${name}:interrupt:${sessionId}:${taskId}`);
          handled();
          return true;
        },
      });
      const install = (generation: number) => installCoreTaskRuntimes({
        ...options(f, bus),
        sessions: sessions(`generation-${generation}`),
        afterCommit: () => {
          publications.push(generation);
          if (generation === 2 && replacement === "rejected reload") {
            throw new Error("Rejected candidate publication");
          }
        },
        installControllers: false,
        appRegistrySnapshot: {
          id: `session-adapter:${generation}`,
          generation,
          entries: [{ appDir: f.appDir, definition: definition() }],
        },
      }, { deferRecovery: true });

      await install(1);
      const listeners = bus.listenerCount;
      if (replacement === "close and reinstall") await closeInstalledAppTaskRuntimes(bus);
      if (replacement === "rejected reload") {
        await expect(install(2)).rejects.toThrow("Rejected candidate publication");
      } else {
        await install(2);
      }
      const acceptedGeneration = replacement === "rejected reload" ? 1 : 2;
      expect(publications).toEqual([1, 2]); // Rollback must not publish the old generation again.
      expect(bus.listenerCount).toBe(listeners);

      // A stale session must be interrupted by the current adapter. It cannot
      // create Task ownership merely because its start event arrived late.
      const interrupted = new Promise<void>((resolve) => { handled = resolve; });
      bus.emit({
        type: "session.start",
        owner: "agent:sample-owner",
        data: {
          sessionId: "obsolete-session", agent: "sample-owner", task: "obsolete",
          trigger: "test", firedAt: Date.now(),
          taskBinding: { appId: "sample", taskId: "work/absent", generation: 1 },
        },
      } as AgentEvent);
      await interrupted;
      expect(calls).toEqual([`generation-${acceptedGeneration}:interrupt:obsolete-session:work/absent`]);
      expect(loadedTaskConfig(f).resourceStore.readTask("work/absent")).toBeNull();

      const inspected = new Promise<void>((resolve) => { handled = resolve; });
      bus.emit({
        type: "session.end",
        owner: "agent:sample-owner",
        data: {
          sessionId: "terminal-session", agent: "sample-owner", status: "done",
          outcome: "done", summary: "finished", durationMs: 1,
        },
      });
      await inspected;
      expect(calls).toEqual([
        `generation-${acceptedGeneration}:interrupt:obsolete-session:work/absent`,
        `generation-${acceptedGeneration}:read:terminal-session`,
      ]);
    },
  );

  it("leaves rejected initial publication inactive and allows a later installation", async () => {
    const f = fixture();
    const bus = eventBus();
    const calls: string[] = [];
    const publications: number[] = [];
    const install = (generation: number) => installCoreTaskRuntimes({
      ...options(f, bus),
      sessions: {
        isLive: () => false,
        lastActivityAt: () => null,
        workflowInterrupted: () => false,
        interrupt: () => true,
        read: (sessionId) => {
          calls.push(`${generation}:read:${sessionId}`);
          return null;
        },
      },
      executeRecovery: async () => { calls.push(`${generation}:recover`); },
      afterCommit: () => {
        publications.push(generation);
        if (generation === 1) throw new Error("Rejected initial publication");
      },
      installControllers: false,
      appRegistrySnapshot: {
        id: `initial-publication:${generation}`,
        generation,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    }, { deferRecovery: true });
    const endSession = async (sessionId: string) => {
      const observed = Promise.withResolvers<void>();
      // Registered after the synchronous Task listener: observing this exact
      // event lets us check absence of adapter calls without a fixed sleep.
      const stop = bus.listen(() => observed.resolve(), { types: ["session.end"] });
      try {
        bus.emit({
          type: "session.end",
          owner: "agent:sample-owner",
          data: {
            sessionId, agent: "sample-owner", status: "done",
            outcome: "done", summary: "finished", durationMs: 1,
          },
        });
        await observed.promise;
      } finally {
        stop();
      }
    };

    await expect(install(1)).rejects.toThrow("Rejected initial publication");
    const listeners = bus.listenerCount;
    await endSession("after-rejection");
    await recoverInstalledAppTasks(bus);
    expect(calls).toEqual([]);
    expect(publications).toEqual([1]);

    expect((await install(2)).installed).toHaveLength(1);
    expect(bus.listenerCount).toBe(listeners);
    await endSession("after-installation");
    await recoverInstalledAppTasks(bus);
    expect(calls).toEqual(["2:read:after-installation", "2:recover"]);
    expect(publications).toEqual([1, 2]);
  });

  it("starts new work from a reloaded definition while an old attempt is still running", async () => {
    const f = fixture();
    const bus = eventBus();
    bus.setPersistenceSubscriber(new DbWriter(join(f.root, "state")).handler);
    const started: string[] = [];
    let releaseOld = () => {};
    const oldBlocked = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const app = definition();
    const concurrentApp = {
      ...app,
      tasks: { ...app.tasks!, maxConcurrent: 2 },
    } as AppDefinition;
    const runtimeOptions = {
      ...options(f, bus),
      // Two Task attempts must be able to overlap while the Host still keeps
      // its foreground slot available for a live May conversation.
      hostCapacity: new HostCapacity(3),
      executors: {
        reviewer: async (attempt: Parameters<TaskExecutor>[0]) => {
          started.push(attempt.task.id);
          if (attempt.task.id === "work/before-reload") await oldBlocked;
          return { state: "converged" as const, summary: "done", facts: ["test:reload"] };
        },
      },
    };

    await installAppTaskRuntimes({
      ...runtimeOptions,
      appRegistrySnapshot: {
        id: "boot:stable-controller:1",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: concurrentApp }],
      },
    });
    expect(
      AppTaskResourceStore.activeFromDb(getDb(join(f.root, "state")), "sample")?.configuredMaxConcurrent(),
    ).toBe(2);
    const attach = (taskId: string) =>
      attachLoadedAppTask({
        bus,
        appDir: f.appDir,
        appId: "sample",
        attachment: {
          kind: "desired",
          intent: {
            id: taskId,
            parentId: "operations",
            outcome: `Run ${taskId}`,
            acceptance: ["Executor returns"],
            agent: "sample-owner",
            executor: "reviewer",
          },
        },
        idempotencyKey: `attach:${taskId}`,
        inputContext: {
          id: `request:${taskId}`,
          source: { kind: "human", id: "operator" },
          input: { kind: "test", data: {} },
        },
      });

    await attach("work/before-reload");
    while (!started.includes("work/before-reload")) await Bun.sleep(1);

    await expect(
      installAppTaskRuntimes({
        ...runtimeOptions,
        appRegistrySnapshot: { id: "boot:stable-controller:remove", generation: 2, entries: [] },
      }),
    ).rejects.toThrow("Cannot remove App sample while it has unfinished Tasks");

    await installAppTaskRuntimes({
      ...runtimeOptions,
      appRegistrySnapshot: {
        id: "boot:stable-controller:2",
        generation: 3,
        entries: [{ appDir: f.appDir, definition: concurrentApp }],
      },
    });
    await attach("work/after-reload");

    const deadline = performance.now() + 1_000;
    while (!started.includes("work/after-reload") && performance.now() < deadline) await Bun.sleep(5);
    expect(started).toEqual(["work/before-reload", "work/after-reload"]);
    releaseOld();
  });

  it.each([true, false])(
    "keeps the registered executor role without a CLI lifecycle (controllers=%s)",
    async (controllers) => {
      const f = fixture();
      const bus = eventBus();
      bus.setPersistenceSubscriber(new DbWriter(join(f.root, "state")).handler);
      let cliRequests = 0;
      bus.subscribeDurableRoute((event) => {
        if (event.type !== "cli.task.requested") return;
        cliRequests += 1;
        return { accepted: true, by: "unexpected-cli-runner", route: "direct" };
      });
      let calls = 0;
      const runtimeOptions = options(f, bus);
      Object.assign(runtimeOptions.manager, {
        agentNames: () => ["sample-owner"],
        getAgentDefinition: () => ({ name: "sample-owner", systemPrompt: "Fixture selected role" }),
      });
      await installAppTaskRuntimes({
        ...runtimeOptions,
        installControllers: controllers,
        executors: {
          codex: async (attempt) => {
            calls += 1;
            expect(attempt.task.executor).toBe("codex");
            expect(attempt.role.instructions).toBe("Fixture selected role");
            return {
              state: "converged",
              summary: "Replacement Codex adapter completed the Task",
              facts: ["test:replacement-codex"],
            };
          },
        },
        appRegistrySnapshot: {
          id: "boot:replacement-executor",
          generation: 1,
          entries: [{ appDir: f.appDir, definition: definition() }],
        },
      });

      const replacementIntent = {
        id: "work/replacement-executor",
        parentId: "operations",
        outcome: "Use the Host-provided Codex adapter",
        acceptance: ["The replacement adapter returns facts"],
        agent: "sample-owner",
        executor: "codex",
      };
      if (controllers)
        await attachLoadedAppTask({
          bus,
          appDir: f.appDir,
          appId: "sample",
          attachment: { kind: "desired", intent: replacementIntent },
          idempotencyKey: "attach:replacement-executor",
          inputContext: {
            id: "request-replacement-executor",
            source: { kind: "human", id: "operator" },
            input: { kind: "sample", data: {} },
          },
        });

      if (!controllers) {
        observeAppTaskIntent(loadedTaskConfig(f), { intent: replacementIntent, appAgent: "sample-owner" });
        await reconcileLoadedAppTaskOnce({
          bus,
          appId: "sample",
          taskId: "work/replacement-executor",
          dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
        });
      }

      const config = loadedTaskConfig(f);
      const deadline = performance.now() + 2_000;
      while (
        !readAcceptedRuntimeAttempt(config, "work/replacement-executor")?.acceptedResult &&
        performance.now() < deadline
      ) {
        await Bun.sleep(5);
      }
      expect(calls).toBe(1);
      expect(cliRequests).toBe(0);
      expect(readAcceptedRuntimeAttempt(config, "work/replacement-executor")).toMatchObject({
        handler: "executor:codex",
        acceptedResult: {
          summary: "Replacement Codex adapter completed the Task",
          facts: ["test:replacement-codex"],
        },
      });
      expect(config.resourceStore.readTask("work/replacement-executor")?.spec.executor).toBe("codex");
    },
  );

  it("delegates a controller attempt across the configured execution boundary", async () => {
    const f = fixture();
    const bus = eventBus();
    bus.setPersistenceSubscriber(new DbWriter(join(f.root, "state")).handler);
    const calls: Array<{ appId: string; taskId: string; lane: string }> = [];

    await installAppTaskRuntimes({
      ...options(f, bus),
      executeAttempt: async ({ appId, taskId, dispatch }) => {
        calls.push({ appId, taskId, lane: dispatch.lane });
        return [];
      },
      appRegistrySnapshot: {
        id: "boot:isolated-attempt",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
    await attachLoadedAppTask({
      bus,
      appDir: f.appDir,
      appId: "sample",
      attachment: {
        kind: "desired",
        intent: {
          id: "work/isolated",
          parentId: "operations",
          outcome: "Run outside the interface event loop",
          acceptance: ["The configured attempt boundary receives the exact Task"],
          agent: "sample-owner",
        },
      },
      idempotencyKey: "attach:isolated",
      inputContext: {
        id: "request-isolated",
        source: { kind: "human", id: "operator" },
        input: { kind: "sample", data: {} },
      },
    });

    const deadline = performance.now() + 1_000;
    while (calls.length === 0 && performance.now() < deadline) await Bun.sleep(5);
    expect(calls).toEqual([{ appId: "sample", taskId: "work/isolated", lane: "human" }]);
  });

  it.each(["before settlement", "after settlement", "new input"] as const)(
    "coalesces a Task's session completion (%s) while preserving recovery wakes",
    async (timing) => {
      const newInput = timing === "new input";
      const f = fixture();
      const bus = eventBus();
      bus.setPersistenceSubscriber(new DbWriter(join(f.root, "state")).handler);
      const persistDir = join(f.root, "state");
      const taskId = "work/session-completion";
      const sessionEnded = Promise.withResolvers<void>();
      const firstNotice = Promise.withResolvers<void>();
      const allNotices = Promise.withResolvers<void>();
      const observedNotices = new Set<string>();
      const sessionAdapter = createTaskSessionRecovery({ persistDir, bus, manager: { hasActiveSession: () => false } as never });
      const settle = Promise.withResolvers<void>();
      const barrierStarted = Promise.withResolvers<void>();
      const releaseBarrier = Promise.withResolvers<void>();
      const lateCheck = Promise.withResolvers<void>();
      const dispatches: string[] = [];
      const consumed: string[][] = [];
      const expectedAttempts = newInput ? 2 : 1;
      let endEvent: AgentEvent;
      const waitFor = async (signal: Promise<void>) => {
        let timer: ReturnType<typeof setTimeout>;
        try {
          await Promise.race([signal, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Expected controller boundary was not reached")), 2_000);
          })]);
        } finally { clearTimeout(timer!); }
      };
      const attach = (id: string, barrier = false) => attachLoadedAppTask({
        bus, appDir: f.appDir, appId: "sample",
        attachment: { kind: "desired", intent: {
          id: barrier ? "work/barrier" : taskId, parentId: "operations",
          outcome: barrier ? "Observe the next queued dispatch" : "Answer every admitted input",
          acceptance: ["Return the saved answer"], executor: "fixture",
          priority: barrier ? "P3" : "P2",
        } },
        idempotencyKey: `attach:${id}`,
        inputContext: { id, source: { kind: "app", id: "caller" }, input: { kind: "message", data: { id } } },
      });
      await installAppTaskRuntimes({
        ...options(f, bus),
        appRegistrySnapshot: { id: "session-completion", generation: 1,
          entries: [{ appDir: f.appDir, definition: definition() }] },
        sessions: { ...sessionAdapter, read(id) {
          const saved = sessionAdapter.read(id);
          if (id.startsWith("session-completion-")) {
            firstNotice.resolve();
            observedNotices.add(id);
            if (observedNotices.size === expectedAttempts) allNotices.resolve();
          }
          return saved;
        } },
        executeAttempt: async (input) => {
          dispatches.push(input.taskId);
          const followups = await reconcileLoadedAppTaskOnce({ bus, ...input });
          if (input.taskId === taskId && dispatches.filter(id => id === taskId).length === 1)
            await attach("barrier", true);
          if (input.taskId === taskId && dispatches.filter(id => id === taskId).length > expectedAttempts)
            lateCheck.resolve();
          return followups;
        },
        executors: { fixture: async (attempt) => {
          if (attempt.task.id === "work/barrier") {
            barrierStarted.resolve();
            await releaseBarrier.promise;
            return { state: "converged", summary: "Queue barrier passed", facts: [] };
          }
          consumed.push((attempt.events.inputs ?? []).map(item => item.key));
          const sessionId = `session-completion-${consumed.length}`;
          writeSessionMeta(persistDir, sessionId, {
            agent: "sample-owner", task: "Answer admitted input", status: "done",
            startedAt: Date.now(), endedAt: Date.now(), source: "app-task-agent", projectId: "sample", kind: "call",
            taskBinding: { appId: "sample", taskId, generation: attempt.task.generation, attemptId: attempt.attemptId },
          });
          endEvent = { type: "session.end", source: "app-task-agent", owner: "agent:sample-owner", data: {
            sessionId, agent: "sample-owner", status: "done", outcome: "done", summary: "Answer ready", durationMs: 1,
          } };
          bus.emit(endEvent);
          if (consumed.length === 1) {
            sessionEnded.resolve();
            await settle.promise;
          }
          return { state: "converged", summary: "Answered admitted input", response: "Saved answer", facts: [],
            inputKeys: (attempt.events.inputs ?? []).map(item => item.key) };
        } },
      });
      try {
        await attach("first");
        await waitFor(sessionEnded.promise);
        if (timing !== "after settlement") await waitFor(firstNotice.promise);
        if (newInput) await attach("second");
        settle.resolve();
        // Same-Task wakes are promoted ahead of this lower-priority barrier.
        // Reaching it observes dispatch completion without a quiet-time sleep.
        await waitFor(barrierStarted.promise);
        await waitFor(allNotices.promise);
        expect(dispatches.filter(id => id === taskId)).toHaveLength(expectedAttempts);
        expect(consumed).toEqual(newInput ? [["attach:first"], ["attach:second"]] : [["attach:first"]]);
        const config = loadedTaskConfig(f);
        for (const id of newInput ? ["first", "second"] : ["first"])
          expect(readAppTaskAdmissionOutcome(config, taskId, `attach:${id}`)).toMatchObject({
            state: "converged", response: "Saved answer",
          });
        // Retain an unfinished attempt without a controller dispatch, as after
        // losing its worker. Its late terminal notice must still reach recovery,
        // even while another Task holds the controller's execution place.
        recordAppTaskTrigger(config, taskId, { type: "fixture.recovery-input", data: {} });
        const retained = claimObservedAppTask(config, { taskId, appAgent: "sample-owner", handler: "auto" });
        if (retained.kind !== "claimed") throw new Error("Expected retained unfinished attempt");
        writeSessionMeta(persistDir, "late-session", {
          agent: "sample-owner", task: "Retained attempt", status: "done",
          startedAt: Date.now(), endedAt: Date.now(), source: "app-task-agent", projectId: "sample", kind: "call",
          taskBinding: { appId: "sample", taskId, generation: retained.generation, attemptId: retained.attemptId },
        });
        const accepted = config.resourceStore.readTask(taskId);
        bus.emit({ ...endEvent!, data: { ...endEvent!.data, sessionId: "late-session" } } as AgentEvent);
        releaseBarrier.resolve();
        await waitFor(lateCheck.promise);
        await closeInstalledAppTaskRuntimes(bus);
        expect(dispatches.filter(id => id === taskId)).toHaveLength(expectedAttempts + 1);
        expect(consumed).toHaveLength(expectedAttempts);
        expect(config.resourceStore.readTask(taskId)).toEqual(accepted);
      } finally {
        settle.resolve();
        releaseBarrier.resolve();
        await closeInstalledAppTaskRuntimes(bus);
      }
    },
  );

  it("delegates startup Task recovery across the configured execution boundary", async () => {
    const f = fixture();
    const bus = eventBus();
    let recoveries = 0;

    await installAppTaskRuntimes({
      ...options(f, bus),
      executeRecovery: async () => {
        recoveries += 1;
      },
      appRegistrySnapshot: {
        id: "boot:isolated-recovery",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });

    await recoverInstalledAppTasks(bus);
    expect(recoveries).toBe(1);
  });

  it("supplies accepted waits to workflow judgment without inferring them from children", async () => {
    const f = fixture();
    const bus = eventBus();
    const agentsRoot = join(f.root, "agents");
    const dir = join(agentsRoot, "sample-owner", "workflows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "wait-context.ts"),
      `
        export const name = "wait-context";
        export const description = "Use the common saved wait context";
        export async function execute(ctx) {
          const waits = ctx.reconciliation.waits.open;
          if (waits.length) return { state: "converged", summary: "Answered another input", facts: ["saved-wait"], result: { waits } };
          const receipt = await ctx.applyTaskChanges({ conditions: [{
            id: "source", type: "source.available", subject: "source:sample", expected: true,
            owner: "app:source",
          }] });
          const current = await ctx.read.tasks.get(ctx.reconciliation.taskId);
          if (current.status !== "running" || receipt.conditionIds[0] !== "source") throw new Error("Live changes ended the attempt");
          return { state: "waiting", summary: "Wait for the source", facts: [] };
        }
      `,
    );
    await installAppTaskRuntimes({
      ...options(f, bus),
      agentsRoot,
      sharedRoot: join(f.root, "shared"),
      installControllers: false,
      appRegistrySnapshot: {
        id: "workflow-waits",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
    const config = loadedTaskConfig(f);
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: {
        id: "wait-context",
        parentId: "operations",
        outcome: "Answer inputs while retaining a wait",
        acceptance: ["Use saved facts"],
        workflow: "wait-context",
      },
    });
    const run = () =>
      reconcileLoadedAppTaskOnce({
        bus,
        appId: "sample",
        taskId: "wait-context",
        dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
      });
    await run();
    expect(config.resourceStore.readTask("wait-context")?.status).toMatchObject({ phase: "waiting" });
    recordAppTaskTrigger(config, "wait-context", { type: "sample.discussion", data: { text: "Explain the source" } });
    await run();
    expect(readAcceptedRuntimeAttempt(config, "wait-context")?.acceptedResult?.result).toMatchObject({
      waits: [{ conditionId: "source", type: "source.available", subject: "source:sample", state: "unknown" }],
    });
    expect(config.resourceStore.readTask("wait-context")?.status.conditionIds).toEqual(["source"]);
  });

  it.each(["result rejection", "execution failure"])(
    "replays full published facts through the installed workflow after %s and reopen",
    async (failure) => {
      setSystemTime(Date.now());
      const f = fixture();
      let bus = eventBus();
      const persistDir = join(f.root, "state");
      const agentsRoot = join(f.root, "agents");
      const dir = join(agentsRoot, "sample-owner", "workflows");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "read-fact.ts"),
        `
      export const name = "read-fact";
      export const description = "Reuse complete publication facts after failed acceptance";
      export async function execute(ctx) {
        const text = "fact-000 ".repeat(1000);
        const fact = await ctx.events.read("sample.observed", "large");
        if (!fact) {
          await ctx.events.emit({ type: "sample.observed", localKey: "large", data: { text } });
          if (${JSON.stringify(failure)} === "execution failure") throw new Error("Lost result after publication");
          return { state: "invalid", summary: "Reject this result after publication", facts: [] };
        }
        if (fact.data.text !== text) throw new Error("Published body was not read in full");
        return { state: "converged", summary: "Verified original fact", facts: ["event:" + fact.eventId],
          result: { length: fact.data.text.length } };
      }
    `,
      );
      const install = async () => {
        const writer = new DbWriter(persistDir);
        bus.setPersistenceSubscriber(writer.handler);
        bus.setDeliveryRecorder(writer.recordDelivery);
        await installAppTaskRuntimes({
          ...options(f, bus),
          agentsRoot,
          sharedRoot: join(f.root, "shared"),
          installControllers: false,
          appRegistrySnapshot: {
            id: "full-event-read",
            generation: 1,
            entries: [{ appDir: f.appDir, definition: definition() }],
          },
        });
      };
      await install();
      let config = loadedTaskConfig(f);
      const taskId = "read-fact";
      const admissionKey = "ask:read-fact";
      admitTaskInput(config, {
        appId: "sample",
        attachment: {
          kind: "desired",
          intent: {
            id: taskId,
            parentId: "operations",
            outcome: "Read publication",
            acceptance: ["Full facts"],
            workflow: "read-fact",
          },
        },
        idempotencyKey: admissionKey,
        inputContext: { id: "read-fact", source: { kind: "app", id: "caller" }, input: { kind: "read" } },
      });
      const run = () =>
        reconcileLoadedAppTaskOnce({
          bus,
          appId: "sample",
          taskId,
          dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
        });
      const answer = () => readLoadedAppTaskInputResult({ bus, appDir: f.appDir, taskId, admissionKey });
      await run();
      const published = getDb(persistDir)
        .prepare("SELECT id, body_ref, body_sha256 FROM events WHERE event_type = 'sample.observed'")
        .get()!;
      expect(published.body_ref).toBeString();
      expect(answer()).toBeNull();
      const task = config.resourceStore.readTask(taskId)!;
      expect(task.status).toMatchObject({ phase: "pending", executionFailures: 1 });
      const attempts = Object.values(config.resourceStore.readTaskContext({ taskIds: [taskId] }).attempts ?? {});
      expect(attempts).toHaveLength(1);
      const first = attempts[0]!;
      expect(first).toMatchObject({
        state: "failed",
        failureReason: failure === "result rejection" ? "HandlerResultInvalid" : "HandlerExecutionFailed",
      });
      expect(first.acceptedResult).toBeUndefined();

      await closeInstalledAppTaskRuntimes(bus);
      closeDb(persistDir);
      bus = eventBus();
      await install();
      config = loadedTaskConfig(f);
      await run();
      expect(Object.keys(config.resourceStore.readTaskContext({ taskIds: [taskId] }).attempts ?? {})).toHaveLength(1);
      expect(answer()).toBeNull();
      setSystemTime(task.status.executionRetryAt!);
      await run();
      const accepted = readAcceptedRuntimeAttempt(config, taskId)!;
      expect(accepted.metadata.id).not.toBe(first.metadata.id);
      expect(accepted.taskGeneration).toBe(first.taskGeneration);
      expect(accepted.acceptedResult).toMatchObject({
        state: "converged",
        result: { length: 9000 },
        facts: ["event:" + published.id],
      });
      expect(answer()).toMatchObject({ attemptId: accepted.metadata.id, result: { length: 9000 } });
      expect(config.resourceStore.readAttempt(first.metadata.id)).toEqual(first);
      expect(
        getDb(persistDir)
          .prepare("SELECT id, body_ref, body_sha256 FROM events WHERE event_type = 'sample.observed'")
          .all(),
      ).toEqual([published]);
      expect(config.resourceStore.isCancelled(taskId)).toBe(false);
    },
  );

  it("admits a direct workflow failure report, retries, and rejects an invalid direct result", async () => {
    const f = fixture();
    const bus = eventBus();
    const agentsRoot = join(f.root, "agents");
    const dir = join(agentsRoot, "sample-owner", "workflows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "direct.ts"),
      `
      export const name = "direct";
      export const description = "One Task outcome";
      export async function execute(ctx) {
        return ctx.done("Task decision produced", {
          state: ctx.input.data.state,
          summary: "Source unavailable",
          facts: ["HTTP:503"],
        });
      }
    `,
    );
    await installAppTaskRuntimes({
      ...options(f, bus),
      agentsRoot,
      sharedRoot: join(f.root, "shared"),
      installControllers: false,
      appRegistrySnapshot: {
        id: "direct-result",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
    const config = loadedTaskConfig(f);
    const taskId = "direct";
    const run = () =>
      reconcileLoadedAppTaskOnce({
        bus,
        appId: "sample",
        taskId,
        dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
      });
    const observe = (state: string) =>
      observeAppTaskIntent(config, {
        appAgent: "sample-owner",
        intent: {
          id: taskId,
          parentId: "operations",
          outcome: "Obtain the sample",
          acceptance: ["Return facts"],
          workflow: "direct",
          input: { state },
        },
      });
    observe("incomplete");
    await run();
    expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult).toMatchObject({
      state: "incomplete",
      facts: ["HTTP:503"],
    });
    expect(config.resourceStore.readTask(taskId)?.status).toMatchObject({ phase: "pending", executionFailures: 1 });
    expect(config.resourceStore.readCancellation(taskId)).toBeNull();
    const retryAt = config.resourceStore.readTask(taskId)!.status.executionRetryAt!;
    expect(retryAt).toBeGreaterThan(Date.now());
    setSystemTime(retryAt + 1);
    await run();
    expect(config.resourceStore.readTask(taskId)?.status.executionFailures).toBe(2);
    observe("invalid");
    setSystemTime(config.resourceStore.readTask(taskId)!.status.executionRetryAt! + 1);
    await run();
    const invalid = config.resourceStore.readTask(taskId)!;
    expect(invalid.status.phase).toBe("attention");
    expect(invalid.status.retryExhausted).toMatchObject({ failures: 3, limit: 3 });
    expect(invalid.status.summary).toContain("Handler result was rejected");
    const attempts = Object.values(config.resourceStore.readTaskContext({ taskIds: [taskId] }).attempts ?? {}).filter(
      (attempt) => attempt.taskGeneration === invalid.metadata.generation,
    );
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.acceptedResult).toBeUndefined();
    expect(attempts[0]?.failureReason).toBe("HandlerResultInvalid");
  });

  it("persists an actual blocked workflow checkpoint across DB reopen and resumes it on fresh input", async () => {
    const f = fixture();
    let bus = eventBus();
    bus.setPersistenceSubscriber(new DbWriter(join(f.root, "state")).handler);
    const agentsRoot = join(f.root, "agents");
    const workflowDir = join(agentsRoot, "sample-owner", "workflows");
    mkdirSync(workflowDir, { recursive: true });
    writeFileSync(
      join(workflowDir, "claim-check.ts"),
      `
      export const name = "claim-check";
      export const description = "Resume a blocked claim from its retained checkpoint";
      export async function execute(ctx) {
        if (ctx.reconciliation.input.confirmed !== true)
          return { ...ctx.blocked("Current facts do not confirm the requirement", { finding: "exact assertion missing" }),
            output: { checkpoint: "reviewed-partial-source", sourceState: false } };
        const checkpoint = ctx.reconciliation.previousAttempt?.acceptedResult?.result?.checkpoint;
        if (checkpoint !== "reviewed-partial-source") throw new Error("retained checkpoint was not supplied");
        return ctx.done("Fresh facts confirmed the requirement", {
          state: "converged", summary: "Fresh facts confirmed the requirement",
          facts: ["verified:current-input", "checkpoint:resumed"],
          actions: [{ kind: "retire-condition", conditionId: "fresh-facts", expectedConditionGeneration: 1,
            reason: "Fresh input now confirms the requirement" }]
        });
      }
    `,
    );
    const app = definition();
    const runtimeOptions = () => ({
      ...options(f, bus),
      agentsRoot,
      sharedRoot: join(f.root, "shared"),
      appRegistrySnapshot: {
        id: "boot:explicit-workflow-blocker",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: {
          ...app,
          tasks: {
            ...app.tasks,
            translateBlockedResult: () => ({ conditions: [{
              id: "fresh-facts", type: "sample.facts.updated", subject: "sample:claim-check",
              expected: { confirmed: true }, owner: "app:sample",
            }] }),
          },
        } }],
      },
    });
    await installAppTaskRuntimes(runtimeOptions());
    const taskId = "work/claim-check";
    const attach = (confirmed: boolean) =>
      attachLoadedAppTask({
        bus,
        appDir: f.appDir,
        appId: "sample",
        attachment: {
          kind: "desired",
          intent: {
            id: taskId,
            parentId: "operations",
            agent: "sample-owner",
            workflow: "claim-check",
            outcome: "Confirm the requirement from current facts",
            acceptance: ["Fresh verified facts and the retained checkpoint decide completion"],
            input: { confirmed },
          },
        },
        idempotencyKey: `claim-check:${confirmed}`,
        inputContext: {
          id: `request-claim-check:${confirmed}`,
          source: { kind: "human", id: "operator" },
          input: { kind: "sample", data: { confirmed } },
        },
      });
    await attach(false);
    const config = loadedTaskConfig(f);
    const deadline = performance.now() + 1500;
    while (config.resourceStore.readTask(taskId)?.status.phase !== "waiting" && performance.now() < deadline)
      await Bun.sleep(5);
    const first = readAcceptedRuntimeAttempt(config, taskId);
    expect(config.resourceStore.readTask(taskId)?.status).toMatchObject({
      phase: "waiting",
      conditionIds: ["fresh-facts"],
      result: { checkpoint: "reviewed-partial-source", sourceState: false },
      facts: [
        'execution-facts:{"finding":"exact assertion missing"}',
        'workflow-blocker-context:{"finding":"exact assertion missing"}',
      ],
    });
    expect(first?.acceptedResult).toMatchObject({
      state: "waiting",
      result: { checkpoint: "reviewed-partial-source", sourceState: false },
    });
    expect(config.resourceStore.isCancelled(taskId)).toBe(false);

    await closeInstalledAppTaskRuntimes(bus);
    closeDb(join(f.root, "state"));
    bus = eventBus();
    bus.setPersistenceSubscriber(new DbWriter(join(f.root, "state")).handler);
    await installAppTaskRuntimes(runtimeOptions());
    const reopened = loadedTaskConfig(f);
    expect(reopened.resourceStore.readTask(taskId)?.status).toMatchObject({
      phase: "waiting",
      conditionIds: ["fresh-facts"],
      result: { checkpoint: "reviewed-partial-source", sourceState: false },
    });
    expect(reopened.resourceStore.readAttempt(first!.metadata.id)?.acceptedResult).toEqual(first!.acceptedResult);

    await attach(true);
    const completionDeadline = performance.now() + 1500;
    while (reopened.resourceStore.readTask(taskId)?.status.phase !== "converged" && performance.now() < completionDeadline)
      await Bun.sleep(5);
    expect(reopened.resourceStore.readTask(taskId)?.status).toMatchObject({
      phase: "converged",
      facts: ["verified:current-input", "checkpoint:resumed"],
    });
    const attempts = Object.values(readTaskSnapshot(reopened).attempts ?? {});
    expect(attempts).toHaveLength(2);
    expect(attempts.find((attempt) => attempt.metadata.id === first!.metadata.id)?.acceptedResult).toMatchObject({
      state: "waiting",
      result: { checkpoint: "reviewed-partial-source", sourceState: false },
    });
    expect(reopened.resourceStore.isCancelled(taskId)).toBe(false);
  });

  it("applies trusted blocked translator retirement and progress report while retaining another wait", async () => {
    const f = fixture();
    let bus = eventBus();
    const agentsRoot = join(f.root, "agents");
    const workflowDir = join(agentsRoot, "sample-owner", "workflows");
    mkdirSync(workflowDir, { recursive: true });
    writeFileSync(
      join(workflowDir, "translated-wait.ts"),
      `
      export const name = "translated-wait";
      export const description = "Resolve one wait and retain another";
      export async function execute(ctx) {
        await ctx.applyTaskChanges({ conditions: [
          { id: "resolved", type: "review.done", subject: "review:resolved", expected: true, owner: "app:sample" },
          { id: "remaining", type: "review.done", subject: "review:remaining", expected: true, owner: "app:sample" },
        ] });
        return { ...ctx.blocked("One independent review remains", { resolved: "review" }),
          output: { checkpoint: "partial-review" } };
      }
    `,
    );
    const app = definition();
    const snapshot = {
      id: "boot:translated-blocked-actions",
      generation: 1,
      entries: [{
        appDir: f.appDir,
        definition: {
          ...app,
          tasks: {
            ...app.tasks,
            translateBlockedResult: () => ({
              actions: [{
                kind: "retire-condition" as const,
                conditionId: "resolved",
                expectedConditionGeneration: 1,
                reason: "The workflow verified this review",
              }],
              report: true as const,
            }),
          },
        },
      }],
    };
    await installAppTaskRuntimes({
      ...options(f, bus), agentsRoot, sharedRoot: join(f.root, "shared"), installControllers: false,
      appRegistrySnapshot: snapshot,
    });
    const config = loadedTaskConfig(f);
    const taskId = "work/translated-wait";
    observeAppTaskIntent(config, { appAgent: "sample-owner", intent: {
      id: taskId, parentId: "operations", workflow: "translated-wait",
      outcome: "Resolve reviewed waits", acceptance: ["Retain only unresolved work"],
    } });
    await reconcileLoadedAppTaskOnce({
      bus, appId: "sample", taskId,
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
    });
    const accepted = readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult;
    expect(config.resourceStore.readTask(taskId)?.status).toMatchObject({
      phase: "waiting",
      conditionIds: ["remaining"],
      result: { checkpoint: "partial-review" },
      facts: [
        'execution-facts:{"resolved":"review"}',
        'workflow-blocker-context:{"resolved":"review"}',
      ],
    });
    expect(accepted).toMatchObject({
      state: "waiting",
      report: true,
      result: { checkpoint: "partial-review" },
      facts: [
        'execution-facts:{"resolved":"review"}',
        'workflow-blocker-context:{"resolved":"review"}',
      ],
    });

    await closeInstalledAppTaskRuntimes(bus);
    closeDb(join(f.root, "state"));
    bus = eventBus();
    await installAppTaskRuntimes({
      ...options(f, bus), agentsRoot, sharedRoot: join(f.root, "shared"), installControllers: false,
      appRegistrySnapshot: snapshot,
    });
    const reopened = loadedTaskConfig(f);
    expect(reopened.resourceStore.readTask(taskId)?.status).toMatchObject({
      phase: "waiting",
      conditionIds: ["remaining"],
      result: { checkpoint: "partial-review" },
    });
    expect(readAcceptedRuntimeAttempt(reopened, taskId)?.acceptedResult).toEqual(accepted);
  });

  it.each([false, true])(
    "result-scope rejection preserves useful evidence before cleanup (Git: %s)",
    async (useGit) => {
      const f = fixture();
      const bus = eventBus();
      if (useGit) {
        const git = (...args: string[]) => promisify(execFile)("git", ["-C", f.appDir, ...args], { timeout: 10_000 });
        writeFileSync(join(f.appDir, ".gitignore"), ".local-proof\n");
        await git("init", "-b", "main");
        await git("config", "user.email", "test@example.com");
        await git("config", "user.name", "Test");
        await git("add", ".");
        await git("commit", "-m", "fixture baseline");
      }
      let artifactPath = "";
      await installAppTaskRuntimes({
        ...options(f, bus),
        installControllers: false,
        executors: {
          worker: async (attempt) => {
            artifactPath = join(attempt.cwd, ".local-proof");
            writeFileSync(artifactPath, "reuse this expensive check");
            return {
              state: "converged",
              summary: "The expensive check succeeded",
              facts: ["check:verified"],
              result: { artifact: artifactPath },
              inputKeys: ["not-an-assigned-input"],
            };
          },
        },
        appRegistrySnapshot: {
          id: "rejected-scope",
          generation: 1,
          entries: [
            {
              appDir: f.appDir,
              definition: {
                ...definition(),
                ...(useGit ? { workspace: { kind: "git", localPath: ".", branch: "main" } } : {}),
              },
            },
          ],
        },
      });
      const config = loadedTaskConfig(f);
      const taskId = "work/rejected-scope";
      admitTaskInput(config, {
        appId: "sample",
        idempotencyKey: "ask:verification",
        attachment: {
          kind: "desired",
          intent: {
            id: taskId,
            parentId: "operations",
            executor: "worker",
            outcome: "Verify the source",
            acceptance: ["Return the verification evidence"],
          },
        },
        inputContext: {
          id: "ask:verification",
          source: { kind: "human", id: "requester" },
          input: { kind: "review", data: {} },
        },
      });
      await reconcileLoadedAppTaskOnce({
        bus,
        appId: "sample",
        taskId,
        dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
      });
      const attempts = Object.values(readTaskSnapshot(config).attempts ?? {});
      expect(attempts).toHaveLength(1);
      const attempt = attempts[0]!;
      expect(attempt.acceptedResult).toBeUndefined();
      expect(attempt.unacceptedResult).toMatchObject({
        summary: "The expensive check succeeded",
        facts: ["check:verified"],
        result: { artifact: artifactPath },
        settlementError: expect.stringContaining("inputKeys"),
      });
      expect(readAppTaskAdmissionOutcome(config, taskId, "ask:verification")).toBeNull();
      expect(readFileSync(artifactPath, "utf8")).toBe("reuse this expensive check");
      if (useGit) expect(attempt.workspace?.disposition).toBe("retained-for-recovery");
    },
  );

  it.each(["input", "condition"] as const)(
    "partial acceptance retains its workspace until remaining %s is settled",
    async (remaining) => {
      const f = fixture();
      const bus = eventBus();
      const git = (cwd: string, ...args: string[]) =>
        promisify(execFile)("git", ["-C", cwd, ...args], { timeout: 10_000 });
      const privateRefs = async () =>
        (await git(f.appDir, "for-each-ref", "--format=%(refname)", "refs/may/workspaces/")).stdout.trim();
      writeFileSync(join(f.appDir, ".gitignore"), "node_modules/\n");
      await git(f.appDir, "init", "-b", "main");
      await git(f.appDir, "config", "user.email", "test@example.com");
      await git(f.appDir, "config", "user.name", "Test");
      await git(f.appDir, "add", ".");
      await git(f.appDir, "commit", "-m", "fixture baseline");
      const remotePath = join(f.root, "origin.git");
      await git(f.root, "init", "--bare", remotePath);
      await git(f.appDir, "remote", "add", "origin", remotePath);
      await git(f.appDir, "push", "-u", "origin", "main");
      let calls = 0;
      let workspacePath = "";
      await installAppTaskRuntimes({
        ...options(f, bus),
        installControllers: false,
        executors: {
          worker: async (attempt) => {
            calls++;
            if (calls === 1) {
              workspacePath = attempt.cwd;
              writeFileSync(join(attempt.cwd, ".local-proof"), "reuse this expensive check");
              if (remaining === "condition")
                await attempt.apply({
                  conditions: ["review", "independent-review"].map((id) => ({
                    id,
                    type: "review.done",
                    subject: `id:${id}`,
                    expected: true,
                    owner: "app:sample",
                  })),
                });
              return {
                state: "converged",
                summary: "Accepted useful contribution",
                facts: ["check:performed"],
                ...(remaining === "input" ? { inputKeys: [] } : {}),
              };
            }
            expect(attempt.cwd).toBe(workspacePath);
            expect(readFileSync(join(attempt.cwd, ".local-proof"), "utf8")).toBe("reuse this expensive check");
            return { state: "converged", summary: "Continued using accepted work", facts: ["check:reused"] };
          },
        },
        appRegistrySnapshot: {
          id: "partial-workspace",
          generation: 1,
          entries: [
            {
              appDir: f.appDir,
              definition: { ...definition(), workspace: { kind: "git", localPath: ".", branch: "main" } },
            },
          ],
        },
      });
      const config = loadedTaskConfig(f);
      const taskId = "work/partial-workspace";
      admitTaskInput(config, {
        appId: "sample",
        idempotencyKey: "ask:verified-change",
        attachment: {
          kind: "desired",
          intent: {
            id: taskId,
            parentId: "operations",
            executor: "worker",
            outcome: "Implement and verify",
            acceptance: ["Verification complete"],
          },
        },
        inputContext: {
          id: "ask:verified-change",
          source: { kind: "human", id: "requester" },
          input: { kind: "review", data: {} },
        },
      });
      const run = () =>
        reconcileLoadedAppTaskOnce({
          bus,
          appId: "sample",
          taskId,
          dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
        });
      await run();
      const accepted = readAcceptedRuntimeAttempt(config, taskId)!;
      expect(accepted.acceptedResult?.summary).toBe("Accepted useful contribution");
      expect(accepted.workspace).toMatchObject({
        disposition: "retained-for-recovery",
        dirtyObservation: { status: "?? .local-proof", truncated: false },
      });
      expect(existsSync(workspacePath)).toBe(true);
      expect(await privateRefs()).not.toBe("");
      expect(config.resourceStore.readTask(taskId)?.status.phase).toBe(remaining === "input" ? "pending" : "waiting");
      const satisfyReview = (id: string) =>
        trackAppTaskConditionEventForTasks(
          config,
          {
            type: "review.done",
            data: { id, state: true },
          },
          [taskId],
        );
      if (remaining === "condition") satisfyReview("review");
      await run();
      expect(calls).toBe(2);
      expect(readAppTaskAdmissionOutcome(config, taskId, "ask:verified-change")?.summary).toBe(
        remaining === "input" ? "Continued using accepted work" : "Accepted useful contribution",
      );
      if (remaining === "condition") {
        // Settling one wait must preserve the workspace for the independent wait.
        expect(config.resourceStore.readTask(taskId)?.status).toMatchObject({
          phase: "waiting",
          conditionIds: ["independent-review"],
        });
        expect(readAcceptedRuntimeAttempt(config, taskId)?.workspace?.disposition).toBe("retained-for-recovery");
        expect(existsSync(workspacePath)).toBe(true);
        expect(await privateRefs()).not.toBe("");
        satisfyReview("independent-review");
        await run();
        expect(calls).toBe(3);
      }
      expect(config.resourceStore.readTask(taskId)?.status.phase).toBe("converged");
      expect(config.resourceStore.readTask(taskId)?.status.conditionIds ?? []).toEqual([]);
      expect(readAcceptedRuntimeAttempt(config, taskId)?.workspace?.disposition).toBe("retained-for-recovery");
      expect(existsSync(workspacePath)).toBe(true);
      expect(readFileSync(join(workspacePath, ".local-proof"), "utf8")).toBe("reuse this expensive check");
      expect((await git(f.appDir, "branch", "--list", accepted.workspace!.branch)).stdout.trim()).not.toBe("");
      expect(await privateRefs()).not.toBe("");
      expect(config.resourceStore.listRecoveryCandidates().items).toEqual([]);
    },
  );

  it.each([
    "last-wait",
    "independent-wait",
    "live-replay",
    "stale",
    "policy-rejected",
    "unauthorized",
    "stop-during-validation",
    "revision-during-validation",
    "new-work-during-cleanup",
    "cleanup-fails",
    "cleanup-fails-after-history",
    "branch-only",
    "private-refs-only",
    "already-removed",
    "clock-reversed",
    "dirty-after-release",
    "cleanup-recording-fails",
  ] as const)(
    "final-result retirement plans Git cleanup after admission: %s",
    async (scenario) => {
      const f = fixture();
      const bus = eventBus();
      const taskId = "work/final-retirement";
      const rejected = [
        "stale",
        "policy-rejected",
        "unauthorized",
        "stop-during-validation",
        "revision-during-validation",
      ].includes(scenario);
      const cleanupFails = scenario === "cleanup-fails" || scenario === "cleanup-fails-after-history";
      const newWork = scenario === "new-work-during-cleanup" || scenario === "cleanup-fails-after-history" || scenario === "clock-reversed";
      const retained = rejected || scenario === "independent-wait" || cleanupFails || scenario === "dirty-after-release";
      const git = (cwd: string, ...args: string[]) =>
        promisify(execFile)("git", ["-C", cwd, ...args], { timeout: 10_000 });
      writeFileSync(join(f.appDir, ".gitignore"), ".local-proof\n");
      await git(f.appDir, "init", "-b", "main");
      await git(f.appDir, "config", "user.email", "test@example.com");
      await git(f.appDir, "config", "user.name", "Test");
      await git(f.appDir, "add", ".");
      await git(f.appDir, "commit", "-m", "fixture baseline");
      const remotePath = join(f.root, "origin.git");
      await git(f.root, "init", "--bare", remotePath);
      await git(f.appDir, "remote", "add", "origin", remotePath);
      await git(f.appDir, "push", "-u", "origin", "main");
      let workspacePath = "";
      let stateBeforeResult: unknown;
      let firstAttemptId = "";
      let nextWorkspacePath = "";
      const newerWorkspacePaths: string[] = [];
      const inspections: unknown[] = [];
      const finalizations: Array<{ outcome: string; state: unknown; requests: number }> = [];
      const publications: AgentEvent[] = [];
      const reconciliationEvents: AgentEvent[] = [];
      bus.subscribe((event) => {
        if (event.type === "app.input.requested") publications.push(event);
        if (event.type === "project.task.reconciled") reconciliationEvents.push(event);
      });
      const readState = () => {
        const config = loadedTaskConfig(f);
        const task = config.resourceStore.readTask(taskId)!;
        return { task, attempt: config.resourceStore.readAttempt(firstAttemptId) };
      };
      const readRequests = () => listAppInboxItems(loadedTaskConfig(f).resourceStore.db);
      let interrupted = false;
      const interruptValidation = () => {
        if (interrupted) return;
        interrupted = true;
        const config = loadedTaskConfig(f);
        if (scenario === "stop-during-validation") {
          stopAppTaskAttempt(config, {
            taskId,
            attemptId: firstAttemptId,
            expectedGeneration: 1,
            reason: "Owner stopped during validation",
          });
        } else if (scenario === "revision-during-validation") {
          const tree = config.resourceStore.readTaskContext({ taskIds: [taskId] });
          const condition = tree.conditions!.review!;
          condition.metadata.generation++;
          condition.metadata.resourceVersion++;
          if (
            !config.resourceStore.commit({
              fences: [{ taskId, resourceVersion: tree.resources![taskId]!.metadata.resourceVersion }],
              conditions: [condition],
            })
          )
            throw new Error("Expected concurrent Condition revision");
        }
      };
      const app = definition();
      await installAppTaskRuntimes({
        ...options(f, bus),
        installControllers: false,
        workspaces: {
          ...gitTaskWorkspaces,
          inspect: async (prepared) => {
            const inspected = await gitTaskWorkspaces.inspect(prepared);
            if (prepared.metadata.path === workspacePath) inspections.push(readState());
            interruptValidation();
            return inspected;
          },
          finalize: async (prepared, outcome) => {
            finalizations.push({ outcome, state: readState(), requests: readRequests().length });
            // The old implementation enters destructive finalization before admission.
            if (!loadedTaskConfig(f).resourceStore.readAttempt(firstAttemptId)?.acceptedResult) interruptValidation();
            if (outcome === "accepted" && newWork && prepared.metadata.path === workspacePath) {
              if (scenario === "clock-reversed") setSystemTime(Date.now() - 60_000);
              const firstStartedAt = Date.parse(readState().attempt!.startedAt);
              for (let index = 0; index < (scenario === "clock-reversed" ? 2 : 17); index++) {
                // The history-eviction cases need strictly newer attempts.
                // Clock rollback is covered separately without this ordering.
                if (scenario !== "clock-reversed") setSystemTime(firstStartedAt + (index + 1) * 1_000);
                admitTaskInput(loadedTaskConfig(f), {
                  appId: "sample",
                  attachment: { kind: "existing", taskId },
                  idempotencyKey: `new-work:${index}`,
                  inputContext: {
                    id: `new-work:${index}`,
                    source: { kind: "human", id: "requester" },
                    input: { kind: "notice", data: {} },
                  },
                });
                await reconcileLoadedAppTaskOnce({
                  bus,
                  appId: "sample",
                  taskId,
                  dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
                });
              }
              const history = loadedTaskConfig(f).resourceStore.readTaskContext({ taskIds: [taskId] });
              if (scenario !== "clock-reversed") expect({
                executions: newerWorkspacePaths.length,
                checks: readTaskChecks(bus).counts,
                firstStillLoaded: !!history.attempts?.[firstAttemptId],
                started: loadedTaskConfig(f).resourceStore.db.prepare(
                  "SELECT attempt_id, started_at FROM app_task_attempts WHERE app_id = 'sample' AND task_id = ? ORDER BY started_at, attempt_id",
                ).all(taskId),
                current: history.resources?.[taskId]?.status.currentAttemptId,
                observed: history.resources?.[taskId]?.status.observedAttemptId,
              }).toMatchObject({ executions: 17, firstStillLoaded: false });
            }
            if (outcome === "accepted" && cleanupFails) throw new Error("fixture cleanup failure");
            if (outcome === "accepted" && scenario === "dirty-after-release")
              writeFileSync(join(prepared.metadata.path, "late-edit.txt"), "preserve late edit");
            if (outcome === "accepted" && scenario === "cleanup-recording-fails")
              loadedTaskConfig(f).resourceStore.db.exec(`
                CREATE TEMP TRIGGER reject_cleanup_record BEFORE UPDATE ON app_task_attempts
                WHEN json_extract(NEW.attempt_json, '$.workspace.disposition') = 'removed'
                BEGIN SELECT RAISE(ABORT, 'fixture cleanup bookkeeping failure'); END;
              `);
            return gitTaskWorkspaces.finalize(prepared, outcome);
          },
        },
        executors: {
          worker: async (attempt) => {
            if (firstAttemptId) {
              nextWorkspacePath = attempt.cwd;
              newerWorkspacePaths.push(attempt.cwd);
              writeFileSync(join(attempt.cwd, ".local-proof"), "new work must survive old cleanup");
              if (scenario === "clock-reversed" && newerWorkspacePaths.length === 1)
                return { state: "converged", summary: "First new request fulfilled", facts: [] };
              return { state: "waiting", summary: "New work in progress", facts: [], reviewAt: Date.now() + 60_000 };
            }
            firstAttemptId = attempt.attemptId;
            workspacePath = attempt.cwd;
            writeFileSync(join(attempt.cwd, ".local-proof"), "reuse this expensive check");
            if (["branch-only", "private-refs-only", "already-removed"].includes(scenario)) {
              const workspace = readState().attempt!.workspace!;
              const headRef = workspace.baseRef.replace(/\/base$/, "/head");
              await git(f.appDir, "update-ref", headRef, workspace.headCommit);
              await git(f.appDir, "worktree", "remove", workspace.path);
              if (scenario !== "branch-only") await git(f.appDir, "branch", "-D", workspace.branch);
              if (scenario === "already-removed") {
                await git(f.appDir, "update-ref", "-d", workspace.baseRef);
                await git(f.appDir, "update-ref", "-d", headRef);
              }
            }
            await attempt.apply({
              conditions: (scenario === "independent-wait" ? ["review", "independent-review"] : ["review"]).map((id) => ({
                id,
                type: "review.done",
                subject: `id:${id}`,
                expected: true,
                owner: "human",
              })),
            });
            const retirement = {
              kind: "retire-condition" as const,
              conditionId: "review",
              expectedConditionGeneration: scenario === "stale" ? 2 : 1,
              reason: "Owner no longer requires this observation",
            };
            if (scenario === "live-replay") await attempt.apply({ actions: [retirement], facts: ["scope:reviewed"] });
            stateBeforeResult = readState();
            return {
              state: "converged",
              summary: "Requested work is fulfilled",
              facts: ["scope:reviewed"],
              result: { artifact: join(attempt.cwd, ".local-proof") },
              requests: [{ id: "notify", appId: "sample", input: { kind: "notice", data: { text: "Work complete" } } }],
              actions: [
                retirement,
                ...(scenario === "unauthorized"
                  ? [
                      {
                        kind: "unblock-task" as const,
                        taskId: "work/sibling",
                        expectedGeneration: 1,
                        reason: "Try to resume another owner's work",
                      },
                    ]
                  : []),
              ],
            };
          },
        },
        appRegistrySnapshot: {
          id: "final-retirement",
          generation: 1,
          entries: [
            {
              appDir: f.appDir,
              definition: {
                ...app,
                workspace: { kind: "git", localPath: ".", branch: "main" },
                task: () => ({
                  kind: "desired",
                  intent: {
                    id: "work/notice",
                    parentId: "operations",
                    outcome: "Handle notice",
                    acceptance: ["Handled"],
                  },
                }),
                tasks: {
                  ...app.tasks!,
                  validateAction: () => (scenario === "policy-rejected" ? "Review is required by App policy" : null),
                },
              },
            },
          ],
        },
      });
      const config = loadedTaskConfig(f);
      if (scenario === "unauthorized") {
        observeAppTaskIntent(config, {
          appAgent: "sample-owner",
          intent: { id: "work/sibling", parentId: "operations", outcome: "Independent work", acceptance: ["Done"] },
        });
        const sibling = claimObservedAppTask(config, {
          taskId: "work/sibling",
          appAgent: "sample-owner",
          handler: "agent:sample-owner",
          reason: "fixture",
        });
        if (sibling.kind !== "claimed") throw new Error("Expected sibling claim");
        deferAppTask(config, sibling, {
          disposition: "waiting",
          summary: "Wait for its owner",
          facts: [],
          reviewAt: Date.now() + 60_000,
        });
      }
      observeAppTaskIntent(config, {
        appAgent: "sample-owner",
        intent: {
          id: taskId,
          parentId: "operations",
          executor: "worker",
          outcome: "Finish work",
          acceptance: ["Done"],
        },
      });
      await reconcileLoadedAppTaskOnce({
        bus,
        appId: "sample",
        taskId,
        dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
      });
      const task = config.resourceStore.readTask(taskId)!;
      const attempt = config.resourceStore.readAttempt(firstAttemptId)!;
      expect(attempt).toBeDefined();
      expect(existsSync(workspacePath)).toBe(retained);
      expect((await git(f.appDir, "branch", "--list", attempt.workspace!.branch)).stdout.trim() !== "").toBe(retained);
      expect(
        (await git(f.appDir, "for-each-ref", "--format=%(refname)", attempt.workspace!.baseRef.replace(/\/base$/, "/"))).stdout.trim() !== "",
      ).toBe(retained);
      expect(readRequests()).toHaveLength(rejected ? 0 : 1);
      expect(publications).toHaveLength(rejected ? 0 : 1);
      if (retained) expect(readFileSync(join(workspacePath, ".local-proof"), "utf8")).toBe("reuse this expensive check");
      if (rejected) {
        expect(attempt.acceptedResult).toBeUndefined();
        expect(task.status.conditionIds).toEqual(["review"]);
        expect(finalizations.every(({ outcome }) => outcome === "failed")).toBe(true);
        if (scenario === "unauthorized")
          expect(attempt.unacceptedResult).toMatchObject({
            summary: "Requested work is fulfilled",
            result: { artifact: join(workspacePath, ".local-proof") },
            settlementError: expect.stringContaining("creator"),
          });
        if (scenario === "unauthorized")
          expect(config.resourceStore.readTask("work/sibling")?.status.phase).toBe("waiting");
        if (scenario === "policy-rejected") expect(attempt.summary).toContain("App policy");
      } else {
        expect(attempt.acceptedResult?.summary).toBe("Requested work is fulfilled");
        expect(task.status.phase).toBe(
          scenario === "independent-wait" || newWork ? "waiting" : "converged",
        );
        expect(task.status.conditionIds ?? []).toEqual(scenario === "independent-wait" ? ["independent-review"] : []);
        expect(attempt.workspace?.disposition).toBe(
          retained || scenario === "cleanup-recording-fails" ? "active" : "removed",
        );
        expect(inspections).toEqual([stateBeforeResult]);
        if (scenario === "independent-wait") expect(finalizations).toEqual([]);
        else
          expect(finalizations[0]).toMatchObject({
            outcome: "accepted",
            requests: 1,
            state: { attempt: { acceptedResult: { state: "converged" }, workspace: { released: true } } },
          });
        if (cleanupFails) {
          expect(attempt.workspace?.cleanupError).toBe("fixture cleanup failure");
          expect(attempt.unacceptedResult).toBeUndefined();
        }
        if (scenario === "dirty-after-release") {
          expect(attempt.workspace?.cleanupError).toContain("dirty");
          expect(readFileSync(join(workspacePath, "late-edit.txt"), "utf8")).toBe("preserve late edit");
        }
        if (scenario === "cleanup-recording-fails") {
          expect(attempt.workspace?.released).toBe(true);
          expect(attempt.unacceptedResult).toBeUndefined();
          expect(reconciliationEvents).toEqual(expect.arrayContaining([
            expect.objectContaining({ data: expect.objectContaining({
              disposition: "converged", workspaceCleanupError: expect.stringContaining("cleanup bookkeeping failure"),
            }) }),
          ]));
        }
        if (newWork) {
          if (scenario === "clock-reversed") expect(new Set(newerWorkspacePaths).size).toBe(2);
          expect(nextWorkspacePath).not.toBe(workspacePath);
          expect(readFileSync(join(nextWorkspacePath, ".local-proof"), "utf8")).toBe("new work must survive old cleanup");
          expect(readAcceptedRuntimeAttempt(config, taskId)?.workspace?.disposition).toBe("active");
          expect(
            (
              await git(
                f.appDir,
                "for-each-ref",
                "--format=%(refname)",
                readAcceptedRuntimeAttempt(config, taskId)!.workspace!.baseRef,
              )
            ).stdout.trim(),
          ).not.toBe("");
        } else if (scenario !== "independent-wait")
          expect(config.resourceStore.listRecoveryCandidates().items).toEqual([]);
      }
    },
    15_000,
  );

  it.each([
    { state: "converged", committed: false },
    { state: "converged", committed: true },
    { state: "waiting", committed: false },
    { state: "waiting", committed: false, actions: true },
    { state: "incomplete", committed: false },
    { state: "incomplete", committed: true },
  ] as const)("preserves workspace and respects the accepted outcome ($state, committed=$committed)", async (scenario) => {
    const f = fixture();
    const bus = eventBus();
    const git = (cwd: string, ...args: string[]) =>
      promisify(execFile)("git", ["-C", cwd, ...args], { timeout: 10_000 });
    await git(f.appDir, "init", "-b", "main");
    await git(f.appDir, "config", "user.email", "test@example.com");
    await git(f.appDir, "config", "user.name", "Test");
    await git(f.appDir, "add", ".");
    await git(f.appDir, "commit", "-m", "fixture baseline");
    let calls = 0;
    let workspacePath = "";
    await installAppTaskRuntimes({
      ...options(f, bus),
      installControllers: false,
      executors: {
        residue: async (attempt) => {
          calls++;
          if (calls === 1) {
            workspacePath = attempt.cwd;
            writeFileSync(join(attempt.cwd, "retained.txt"), "unfinished source\n");
            if (scenario.committed) {
              await git(attempt.cwd, "add", "retained.txt");
              await git(attempt.cwd, "commit", "-m", "retained change");
            }
          } else {
            expect(attempt.cwd).toBe(workspacePath);
            expect(readFileSync(join(attempt.cwd, "retained.txt"), "utf8")).toBe("unfinished source\n");
          }
          if (calls === 1 && "actions" in scenario) await attempt.apply({
            conditions: [{
              id: "obsolete",
              type: "review.done",
              subject: "id:obsolete",
              expected: true,
              owner: "app:sample",
            }],
          });
          return {
            state: calls === 1 ? scenario.state : "converged",
            summary: "Claimed handler outcome",
            facts: ["provider:facts"],
            ...(calls === 1 && scenario.state === "waiting"
              ? {
                  conditions: [{
                    id: "resume",
                    type: "review.done",
                    subject: "id:resume",
                    expected: true,
                    owner: "app:sample" as const,
                  }],
                }
              : {}),
            ...("actions" in scenario && calls === 1
              ? {
                  result: { retiredCondition: "obsolete" },
                  actions: [
                    {
                      kind: "retire-condition" as const,
                      conditionId: "obsolete",
                      expectedConditionGeneration: 1,
                      reason: "The independent observation is no longer required",
                    },
                  ],
                }
              : {}),
          };
        },
      },
      appRegistrySnapshot: {
        id: "boot:workspace-rejection",
        generation: 1,
        entries: [
          {
            appDir: f.appDir,
            definition: {
              ...definition(),
              workspace: { kind: "git", localPath: ".", branch: "main" },
            },
          },
        ],
      },
    });
    const config = loadedTaskConfig(f);
    const taskId = "work/workspace-rejection";
    observeAppTaskIntent(config, { appAgent: "sample-owner", intent: {
      id: "work/existing-target", parentId: "operations", outcome: "Original assignment",
      acceptance: ["Reviewed"], executor: "residue",
    } });
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: {
        id: taskId,
        parentId: "operations",
        outcome: "Preserve unfinished work",
        acceptance: ["Preserve local work; a committed candidate is sufficient without integration"],
        agent: "sample-owner",
        executor: "residue",
      },
    });
    const run = () =>
      reconcileLoadedAppTaskOnce({
        bus,
        appId: "sample",
        taskId,
        dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
      });
    setSystemTime(new Date());
    await run();
    if (scenario.state === "converged") {
      const accepted = readAcceptedRuntimeAttempt(config, taskId)!;
      expect(accepted).toMatchObject({
        taskGeneration: 1,
        acceptedResult: { state: "converged", summary: "Claimed handler outcome" },
        workspace: {
          disposition: scenario.committed ? "active" : "retained-for-recovery",
          ...(!scenario.committed
            ? { dirtyObservation: { status: "?? retained.txt", truncated: false } }
            : {}),
        },
      });
      expect(readLoadedAppTaskView({ bus, appDir: f.appDir, taskId })).toMatchObject({
        status: "idle",
        facts: expect.arrayContaining(["provider:facts"]),
      });
      expect(readFileSync(join(accepted.workspace!.path, "retained.txt"), "utf8")).toBe("unfinished source\n");
      expect(existsSync(join(f.appDir, "retained.txt"))).toBe(false);
      for (let index = 0; index < 3; index++) await recoverInstalledAppTasks(bus);
      await run();
      expect(calls).toBe(1);
      expect(config.resourceStore.listRecoveryCandidates().items.map(({ taskId }) => taskId)).not.toContain(taskId);
      return;
    }
    if (scenario.state === "waiting") {
      const accepted = readAcceptedRuntimeAttempt(config, taskId)!;
      expect(accepted).toMatchObject({
        taskGeneration: 1,
        acceptedResult: { state: "waiting", summary: "Claimed handler outcome" },
        workspace: {
          disposition: scenario.committed ? "active" : "retained-for-recovery",
          ...(!scenario.committed
            ? { dirtyObservation: { status: "?? retained.txt", truncated: false } }
            : {}),
        },
      });
      expect(config.resourceStore.readTask(taskId)?.status).toMatchObject({
        phase: "waiting",
        conditionIds: ["resume"],
        workspaceAttemptId: accepted.metadata.id,
      });
      expect(config.resourceStore.readTaskConditions(taskId)).toHaveLength(1);
      if ("actions" in scenario) {
        expect(config.resourceStore.readTaskConditions(taskId).map(({ metadata }) => metadata.id)).toEqual(["resume"]);
        expect(accepted.acceptedResult?.result).toEqual({ retiredCondition: "obsolete" });
      }
      // Reopen file-backed state before recovery: exact workspaceAttemptId, path,
      // index and untracked bytes must remain reusable while the Condition waits.
      const restarted = loadedTaskConfig(f);
      expect(restarted.resourceStore.readTaskWorkspace(taskId, 1)?.path).toBe(workspacePath);
      expect(readFileSync(join(workspacePath, "retained.txt"), "utf8")).toBe("unfinished source\n");
      for (let index = 0; index < 3; index++) await recoverInstalledAppTasks(bus);
      await run();
      expect(calls).toBe(1);
      trackAppTaskConditionEventForTasks(restarted, {
        type: "review.done",
        data: { id: "resume", state: true },
      }, [taskId]);
      await run();
      expect(calls).toBe(2);
      expect(readAcceptedRuntimeAttempt(config, taskId)).toMatchObject({
        acceptedResult: { state: "converged", summary: "Claimed handler outcome" },
        workspace: { disposition: scenario.committed ? "active" : "retained-for-recovery" },
      });
      expect(readFileSync(join(workspacePath, "retained.txt"), "utf8")).toBe("unfinished source\n");
      return;
    }
    expect(readLoadedAppTaskView({ bus, appDir: f.appDir, taskId })).toMatchObject({
      status: "pending",
      summary: expect.stringContaining("Outcome not achieved"),
      facts: expect.arrayContaining(["provider:facts"]),
    });
    for (let index = 0; index < 3; index++) await recoverInstalledAppTasks(bus);
    await run();
    expect(calls).toBe(1);
    const tree = readTaskSnapshot(config);
    expect(tree.resources?.[taskId]?.status.result).toBeUndefined();
    expect(tree.resources?.["work/existing-target"]?.spec.outcome).toBe("Original assignment");
    expect(tree.resources?.["work/existing-target"]?.metadata.generation).toBe(1);
    expect(Object.values(tree.attempts ?? {})).toEqual([
      expect.objectContaining({
        state: "completed",
        acceptedResult: expect.objectContaining({ state: "incomplete" }),
        workspace: expect.objectContaining({
          disposition: "retained-for-recovery",
        }),
      }),
    ]);
    const retained = Object.values(tree.attempts ?? {})[0]!.workspace!;
    expect(config.resourceStore.readCancellation(taskId)).toBeNull();
    expect(readFileSync(join(retained.path, "retained.txt"), "utf8")).toBe("unfinished source\n");
    if (scenario.state === "incomplete")
      expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult?.facts).toEqual(
        expect.arrayContaining(["provider:facts", retained.path]),
      );
    // Simulate explicit repair/integration in this local Git fixture. A prior
    // guard rejection must not make the same Task permanently unfinishable.
    if (!scenario.committed) {
      await git(retained.path, "add", "retained.txt");
      await git(retained.path, "commit", "-m", "explicit fixture recovery");
    }
    await git(f.appDir, "merge", "--ff-only", retained.branch);
    setSystemTime(new Date(config.resourceStore.readTask(taskId)!.status.executionRetryAt!));
    await run();
    expect(calls).toBe(2);
    expect(readAcceptedRuntimeAttempt(config, taskId)).toMatchObject({
      taskGeneration: 1,
      acceptedResult: { state: "converged", summary: "Claimed handler outcome" },
      workspace: { disposition: "removed" },
    });
    expect(config.resourceStore.isCancelled(taskId)).toBe(false);
    expect(config.resourceStore.listRecoveryCandidates().items.map(({ taskId }) => taskId)).not.toContain(taskId);
    expect(readFileSync(join(f.appDir, "retained.txt"), "utf8")).toBe("unfinished source\n");
  });

  it.each(["invalid-state", "self-unblock"])("paces %s and accepts a corrected result on the same Task", async (invalid) => {
    const f = fixture();
    const bus = eventBus();
    bus.setPersistenceSubscriber(new DbWriter(join(f.root, "state")).handler);
    let calls = 0;
    const rejection = invalid === "invalid-state"
      ? "Handler result was rejected: state must be converged, waiting, or incomplete"
      : "Handler actions were rejected: Handler action cannot unblock its own running task work/invalid-result; return the attempt result without a self-unblock action";
    await installAppTaskRuntimes({
      ...options(f, bus),
      executors: {
        invalid: async (attempt) => {
          calls += 1;
          if (calls === 1) return invalid === "invalid-state"
            ? ({ state: "error", summary: "Invalid authored state", facts: [] } as never)
            : { state: "converged", summary: "Invalid self action", facts: ["fixture:prepared"], actions: [{
              kind: "unblock-task", taskId: attempt.task.id, expectedGeneration: attempt.task.generation, reason: "Done",
            }] };
          expect(attempt.previousAttempt?.summary).toBe(rejection);
          return { state: "converged", summary: "Corrected result", facts: ["fixture:corrected"] };
        },
      },
      appRegistrySnapshot: {
        id: "boot:invalid-handler-result",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
    await attachLoadedAppTask({
      bus,
      appDir: f.appDir,
      appId: "sample",
      attachment: {
        kind: "desired",
        intent: {
          id: "work/invalid-result",
          parentId: "operations",
          outcome: "Settle a rejected result",
          acceptance: ["Invalid output is rejected and the same work can continue"],
          agent: "sample-owner",
          executor: "invalid",
        },
      },
      idempotencyKey: "attach:invalid-result",
      inputContext: {
        id: "request-invalid-result",
        source: { kind: "human", id: "operator" },
        input: { kind: "sample", data: {} },
      },
    });
    const config = appTaskContext({
      appDir: f.appDir,
      projectDir: f.projectDir,
      agent: "sample-owner",
      maxConcurrent: 1,
      resourceStore: AppTaskResourceStore.activeFromDb(getDb(join(f.root, "state")), "sample")!,
    });
    const deadline = performance.now() + 1_000;
    while (!config.resourceStore.readTask("work/invalid-result")?.status.executionRetryAt && performance.now() < deadline) {
      await Bun.sleep(5);
    }
    expect(config.resourceStore.readTask("work/invalid-result")?.status).toMatchObject({
      phase: "pending",
      observedGeneration: 1,
      summary: rejection,
    });
    for (let index = 0; index < 3; index += 1) await recoverInstalledAppTasks(bus);
    expect(calls).toBe(1);
    expect(config.resourceStore.listRecoveryCandidates().items.map((item) => item.taskId)).not.toContain(
      "work/invalid-result",
    );
    expect(Object.values(readTaskSnapshot(config).attempts ?? {})).toContainEqual(
      expect.objectContaining({
        taskId: "work/invalid-result",
        state: "failed",
        failureReason: "HandlerResultInvalid",
      }),
    );
    expect(config.resourceStore.readTask("work/invalid-result")?.status.executionRetryAt).toBeGreaterThan(Date.now());
    makeTaskRetryDue(config.resourceStore, "work/invalid-result");
    await recoverInstalledAppTasks(bus);
    const correctedDeadline = performance.now() + 1500;
    while (!readAcceptedRuntimeAttempt(config, "work/invalid-result")?.acceptedResult && performance.now() < correctedDeadline)
      await Bun.sleep(5);
    expect(readAcceptedRuntimeAttempt(config, "work/invalid-result")?.acceptedResult?.summary).toBe("Corrected result");
    expect(calls).toBe(2);
    expect(config.resourceStore.isCancelled("work/invalid-result")).toBe(false);
  });

  it("bounds controller retries by default while unrelated work progresses", async () => {
    const f = fixture();
    const bus = eventBus();
    bus.setPersistenceSubscriber(new DbWriter(join(f.root, "state")).handler);
    let calls = 0;
    await installCoreTaskRuntimes({
      ...options(f, bus),
      executors: {
        broken: async () => {
          calls += 1;
          throw new Error("fixture execution failed");
        },
        healthy: async () => ({
          state: "converged",
          summary: "Verified independent work",
          facts: ["test:verified"],
        }),
      },
      appRegistrySnapshot: {
        id: "boot:controller-retry",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
    const config = loadedTaskConfig(f);
    const attach = (executor: string) =>
      attachLoadedAppTask({
        bus,
        appDir: f.appDir,
        appId: "sample",
        idempotencyKey: `attach:${executor}`,
        attachment: {
          kind: "desired",
          intent: {
            id: `work/${executor}`,
            parentId: "operations",
            outcome: `Complete ${executor}`,
            acceptance: ["Verified result"],
            executor,
          },
        },
        inputContext: {
          id: `request-${executor}`,
          source: { kind: "human", id: "operator" },
          input: { kind: "sample", data: {} },
        },
      });
    await attach("broken");
    const deadline = performance.now() + 6_000;
    for (let failures = 1; failures <= 3; failures++) {
      while ((config.resourceStore.readTask("work/broken")?.status.executionFailures ?? 0) < failures && performance.now() < deadline)
        await Bun.sleep(5);
      expect(config.resourceStore.readTask("work/broken")?.status.executionFailures).toBe(failures);
      if (failures < 3) {
        expect(config.resourceStore.readTask("work/broken")?.status.executionRetryAt).toBeGreaterThan(Date.now());
        makeTaskRetryDue(config.resourceStore, "work/broken");
        await recoverInstalledAppTasks(bus);
      }
    }
    expect(calls, JSON.stringify(config.resourceStore.readTaskContext({ taskIds: ["work/broken"] }).attempts)).toBe(3);
    expect(config.resourceStore.readTask("work/broken")?.status).toMatchObject({
      phase: "attention",
      executionFailures: 3,
      retryExhausted: { failures: 3, limit: 3 },
    });
    for (let index = 0; index < 3; index += 1) await recoverInstalledAppTasks(bus);
    await attach("healthy");
    const healthyDeadline = performance.now() + 1_000;
    while (!readAcceptedRuntimeAttempt(config, "work/healthy")?.acceptedResult && performance.now() < healthyDeadline)
      await Bun.sleep(5);
    expect(readAcceptedRuntimeAttempt(config, "work/healthy")?.acceptedResult?.summary).toBe(
      "Verified independent work",
    );
    expect(calls).toBe(3);
    expect(config.resourceStore.readTask("work/broken")?.status.executionRetryAt).toBeUndefined();
    expect(config.resourceStore.isCancelled("work/broken")).toBe(false);
    expect(config.resourceStore.listRecoveryCandidates().items.map((item) => item.taskId)).not.toContain("work/broken");
  });

  it.each(["normal", "direct-agent"])(
    "retains a worker failure report and resumes the same input after reopen (%s)",
    async (route) => {
      setSystemTime(new Date());
      const f = fixture();
      let bus = eventBus();
      const persistDir = join(f.root, "state");
      const taskId = "work/optional";
      const decision = {
        state: "incomplete" as const,
        summary: "Optional feature is not feasible",
        facts: ["analysis:feasibility"],
        result: { partial: "Feasibility findings" },
      };
      let repaired = false;
      let calls = 0;
      const currentOutcome = () =>
        repaired
          ? {
              state: "converged" as const,
              summary: "Feature verified",
              facts: ["test:feature"],
              result: { feature: "working" },
            }
          : decision;
      const agents: TaskAgentRunner = {
        available: () => true,
        prepare: async () => true,
        role: (agent) => ({ agent, instructions: "Finish the assigned feature" }),
        snapshot: () => agents,
        async execute(attempt) {
          calls++;
          if (repaired) expect(attempt.attempt.previousAttempt?.acceptedResult).toMatchObject(decision);
          return { handlerResult: normalizeTaskHandlerResult(currentOutcome(), { type: "done", summary: "Report", runId: null }), runId: null };
        },
      };
      const app = defineApp({
        ...definition(),
        task: () => ({
          kind: "desired" as const,
          intent: {
            id: taskId,
            parentId: "operations",
            outcome: "Build optional feature",
            acceptance: ["Feature works"],
            ...(route === "normal" ? { executor: "fixture" } : {}),
          },
        }),
      });
      const install = () =>
        installCoreTaskRuntimes({
          ...options(f, bus),
          installControllers: false,
          agents,
          executors: {
            fixture: async (attempt) => {
              calls++;
              if (repaired) expect(attempt.previousAttempt?.acceptedResult).toMatchObject(decision);
              return currentOutcome();
            },
          },
          appRegistrySnapshot: {
            id: "boot:failure-report",
            generation: 1,
            entries: [{ appDir: f.appDir, definition: app }],
          },
        });
      await install();
      const config = loadedTaskConfig(f);
      const createHost = (state: AppTaskContext) =>
        new AppInboxHost({
          db: state.resourceStore.db,
          apps: [app],
          attachTask: (input) => {
            return admitTaskInput(state, input);
          },
          readDependency: ({ dependency, admissionKey }) =>
            createAppTaskCapability({ bus }).readDependency({
              appDir: f.appDir,
              dependency,
              admissionKey,
            }),
        });
      const host = createHost(config);
      host.admit({
        id: "request-feature",
        appId: "sample",
        source: { kind: "human", id: "operator" },
        input: { kind: "sample", data: {} },
      });

      const run = () =>
        reconcileLoadedAppTaskOnce({
          bus,
          appId: "sample",
          taskId,
          dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
        });
      const events: AgentEvent[] = [];
      bus.subscribe((event) => events.push(event));
      expect(await run()).toEqual([]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "project.task.reconciled",
          data: expect.objectContaining({ project: "sample", taskId }),
        }),
      );
      expect(events).not.toContainEqual(expect.objectContaining({ type: "app.dependency.updated" }));
      const reported = readAcceptedRuntimeAttempt(config, taskId)!;
      expect(reported.acceptedResult).toMatchObject(decision);
      expect(config.resourceStore.isCancelled(taskId)).toBe(false);

      expect(host.get("request-feature")).toMatchObject({
        status: "handling",
        waitingOn: { kind: "task", id: taskId },
      });
      const admissionKey = host.get("request-feature")!.taskAdmissionKey!;
      expect(readLoadedAppTaskInputResult({ bus, appDir: f.appDir, taskId, admissionKey })).toBeNull();

      await closeInstalledAppTaskRuntimes(bus);
      closeDb(persistDir);
      bus = eventBus();
      await install();
      const reopened = loadedTaskConfig(f);
      const resumedHost = createHost(reopened);
      recordAppTaskTrigger(reopened, taskId, { type: "sample.wake", eventId: 88 });
      for (let index = 0; index < 3; index++) {
        await recoverInstalledAppTasks(bus);
        expect(await run()).toEqual([]);
      }
      expect(calls).toBe(1);
      expect(reopened.resourceStore.readAttempt(reported.metadata.id)).toEqual(reported);
      expect(Object.values(readTaskSnapshot(reopened).attempts ?? {})).toHaveLength(1);
      const tasks = new HumanTaskService(getDb(persistDir), {
        snapshot: () => ({ id: "failure:read", generation: 1, entries: [{ appDir: f.appDir, definition: app }] }),
      });
      expect(tasks.getTask({ appId: "sample", taskId })).toMatchObject({
        status: "pending",
        terminal: false,
        result: decision.result,
        facts: decision.facts,
        summary: expect.stringContaining("continuing after backoff"),
      });
      repaired = true;
      advanceRuntimeTaskRetry(reopened, taskId);
      await run();
      expect(calls).toBe(2);
      expect(readLoadedAppTaskInputResult({ bus, appDir: f.appDir, taskId, admissionKey })).toMatchObject({
        state: "converged",
        summary: "Feature verified",
        result: { feature: "working" },
      });

      await resumedHost.recoverTaskResults();
      expect(resumedHost.get("request-feature")).toMatchObject({
        status: "done",
        result: { summary: "Feature verified" },
      });
      expect(reopened.resourceStore.isCancelled(taskId)).toBe(false);
      expect(tasks.getTask({ appId: "sample", taskId })?.result).toEqual({ feature: "working" });
      expect(reopened.resourceStore.readAttempt(reported.metadata.id)).toEqual(reported);
    },
  );

  it("counts failed executions once when another connection admits input during failure persistence", async () => {
    const f = fixture();
    const bus = eventBus();
    let calls = 0;
    await installCoreTaskRuntimes({
      ...options(f, bus),
      installControllers: false,
      executors: {
        broken: async () => {
          calls++;
          throw new Error("fixture execution failed");
        },
      },
      appRegistrySnapshot: {
        id: "boot:failure-contention",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
    const config = loadedTaskConfig(f);
    const taskId = "work/failure-contention";
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: {
        id: taskId,
        parentId: "operations",
        outcome: "Bound genuine failures despite new input",
        acceptance: ["Failures remain counted"],
        executor: "broken",
      },
      trigger: { type: "sample.work", eventId: 100 },
    });
    const db = openDatabase(join(f.root, "state", "may.db"));
    const concurrent = appTaskContext({
      appDir: f.appDir,
      projectDir: f.appDir,
      agent: "sample-owner",
      maxConcurrent: 1,
      resourceStore: AppTaskResourceStore.activeFromDb(db, "sample")!,
    });
    const commit = AppTaskResourceStore.prototype.commit;
    const racedAttempts = new Set<string>();
    let saves = 0;
    AppTaskResourceStore.prototype.commit = function (mutation) {
      const failure = mutation.attempts?.find(
        (attempt) =>
          attempt.taskId === taskId && attempt.state === "failed" && attempt.failureReason === "HandlerExecutionFailed",
      );
      if (failure) {
        saves++;
        if (!racedAttempts.has(failure.metadata.id)) {
          racedAttempts.add(failure.metadata.id);
          recordAppTaskTrigger(concurrent, taskId, { type: "sample.changed", eventId: 100 + racedAttempts.size });
        }
      }
      return commit.call(this, mutation);
    };
    try {
      for (let index = 0; index < 3; index++) {
        if (index) advanceRuntimeTaskRetry(config, taskId);
        await reconcileLoadedAppTaskOnce({
          bus,
          appId: "sample",
          taskId,
          dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
        }).catch(() => {});
      }
    } finally {
      AppTaskResourceStore.prototype.commit = commit;
      db.close();
    }
    expect(calls).toBe(3);
    expect(racedAttempts.size).toBe(3);
    expect(saves).toBe(6); // Each failed transaction is retried, not the executor.
    expect(config.resourceStore.readTask(taskId)?.status).toMatchObject({ phase: "attention", executionFailures: 3 });
    const tree = readTaskSnapshot(config);
    expect(Object.values(tree.attempts ?? {})).toHaveLength(3);
    for (const attempt of Object.values(tree.attempts ?? {})) {
      expect(attempt).toMatchObject({ state: "failed", failureReason: "HandlerExecutionFailed" });
    }
    expect(tree.taskTriggers?.[taskId]?.events?.map((entry) => entry.event.eventId).sort()).toEqual([
      100, 101, 102, 103,
    ]);
  });

  it("persists retry backoff across independent wakes and a fresh process", async () => {
    const f = fixture();
    const bus = eventBus();
    const reports: Record<string, unknown>[] = [];
    bus.subscribe((event) => {
      if (event.type === "project.task.reconciled") reports.push(event.data as Record<string, unknown>);
    });
    let calls = 0;
    await installCoreTaskRuntimes({
      ...options(f, bus),
      installControllers: false,
      executors: {
        broken: async () => {
          calls += 1;
          throw new Error("fixture execution failed");
        },
      },
      appRegistrySnapshot: {
        id: "boot:durable-retry",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
    const config = loadedTaskConfig(f);
    const taskId = "work/bounded-retry";
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: {
        id: taskId,
        parentId: "operations",
        outcome: "Finish despite transient failures",
        acceptance: ["The result is verified"],
        executor: "broken",
      },
      trigger: { type: "sample.work", eventId: 100, data: { itemId: "bounded-retry" } },
    });
    const run = () =>
      reconcileLoadedAppTaskOnce({
        bus,
        appId: "sample",
        taskId,
        dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
      });
    // Each call is an independent wake, not a controller's own retry timer.
    for (let index = 0; index < 2; index += 1) {
      if (index) advanceRuntimeTaskRetry(config, taskId);
      await run().catch(() => {});
      const failureCount = calls;
      await run();
      expect(calls).toBe(failureCount);
    }
    expect(calls).toBe(2);
    const cooling = config.resourceStore.readTask(taskId)!;
    expect(cooling.status.phase).toBe("pending");
    expect(reports.at(-1)).toMatchObject({ disposition: "retrying", retryAt: cooling.status.executionRetryAt });
    expect(cooling.status.executionRetryAt).toBeGreaterThan(Date.now());
    expect(readTaskSnapshot(config).taskTriggers?.[taskId]?.events).toEqual([
      expect.objectContaining({ event: expect.objectContaining({ eventId: 100 }) }),
    ]);
    expect(Object.values(readTaskSnapshot(config).attempts ?? {})).toHaveLength(2);

    // A new diagnostic/event ID cannot shorten the persisted cooldown.
    recordAppTaskTrigger(config, taskId, { type: "sample.diagnostic", eventId: 101, data: {} });
    expect(
      config.resourceStore
        .readTaskContext({ taskIds: [taskId] })
        .taskTriggers?.[taskId]?.events?.map((entry) => entry.event.eventId),
    ).toEqual([100, 101]);
    await run();
    expect(calls).toBe(2);
    const coolingVersion = config.resourceStore.readTask(taskId)!.metadata.resourceVersion;
    await run();
    expect(
      config.resourceStore
        .readTaskContext({ taskIds: [taskId] })
        .taskTriggers?.[taskId]?.events?.map((entry) => entry.event.eventId),
    ).toEqual([100, 101]);
    expect(config.resourceStore.readTask(taskId)!.metadata.resourceVersion).toBe(coolingVersion);

    await closeInstalledAppTaskRuntimes(bus);
    closeDb(join(f.root, "state"));
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--eval",
        `
      import { getDb, closeDb } from ${JSON.stringify(new URL("../../../lib/db/connection.ts", import.meta.url).pathname)};
      import { AppTaskResourceStore } from ${JSON.stringify(new URL("../state/app-task-resource-store.ts", import.meta.url).pathname)};
      import { appTaskContext, claimObservedAppTask } from ${JSON.stringify(new URL("./app-task-reconciler.ts", import.meta.url).pathname)};
      const persistDir = ${JSON.stringify(join(f.root, "state"))};
      // This probe is a Task worker, not a second Host schema owner.
      const resourceStore = AppTaskResourceStore.activeFromDb(getDb(persistDir, { existingSchemaOnly: true }), "sample");
      const config = appTaskContext({ appDir: ${JSON.stringify(f.appDir)}, projectDir: ${JSON.stringify(f.appDir)}, agent: "sample-owner", maxConcurrent: 1, resourceStore });
      const result = claimObservedAppTask(config, { taskId: ${JSON.stringify(taskId)}, appAgent: "sample-owner", handler: "auto", reason: "attempt-recovery" });
      console.log(JSON.stringify({ kind: result.kind, attempts: Object.keys(resourceStore.readSnapshot().attempts).length }));
      closeDb(persistDir);
    `,
      ],
      { timeout: 10_000 },
    );
    expect(JSON.parse(stdout)).toEqual({ kind: "waiting", attempts: 2 });

    const restarted = loadedTaskConfig(f);
    expect(
      restarted.resourceStore
        .readTaskContext({ taskIds: [taskId] })
        .taskTriggers?.[taskId]?.events?.map((entry) => entry.event.eventId),
    ).toEqual([100, 101]);
    advanceRuntimeTaskRetry(restarted, taskId);
    expect(
      restarted.resourceStore
        .readTaskContext({ taskIds: [taskId] })
        .taskTriggers?.[taskId]?.events?.map((entry) => entry.event.eventId),
    ).toEqual([100, 101]);
    const retry = claimObservedAppTask(restarted, { taskId, appAgent: "sample-owner", handler: "auto" });
    expect(retry.kind).toBe("claimed");
    if (retry.kind !== "claimed") throw new Error("expected due retry");
    expect(retry.generation).toBe(1);
    expect(retry.events.map((entry) => entry.event.eventId)).toEqual([100, 101]);
    expect(completeAppTask(restarted, retry, { summary: "Repair verified", facts: ["test:verified"] }).status).toBe(
      "applied",
    );
  });

  it("retries the same Task after an executor process failure", async () => {
    const f = fixture();
    const bus = eventBus();
    bus.setPersistenceSubscriber(new DbWriter(join(f.root, "state")).handler);
    let calls = 0;

    await installAppTaskRuntimes({
      ...options(f, bus),
      executors: {
        "codex-goal": async (attempt) => {
          calls += 1;
          expect(attempt.task.id).toBe("work/resume-codex-goal");
          if (calls === 1) throw new Error("temporary Codex process failure");
          return {
            state: "converged",
            summary: "The same Task resumed and completed",
            facts: ["test:same-task-resumed"],
          };
        },
      },
      appRegistrySnapshot: {
        id: "boot:resume-codex-goal",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });

    await attachLoadedAppTask({
      bus,
      appDir: f.appDir,
      appId: "sample",
      attachment: {
        kind: "desired",
        intent: {
          id: "work/resume-codex-goal",
          parentId: "operations",
          outcome: "Finish one goal despite a process restart",
          acceptance: ["The same Task reaches an accepted result"],
          agent: "sample-owner",
          executor: "codex-goal",
        },
      },
      idempotencyKey: "attach:resume-codex-goal",
      inputContext: {
        id: "request-resume-codex-goal",
        source: { kind: "human", id: "operator" },
        input: { kind: "sample", data: {} },
      },
    });

    const config = loadedTaskConfig(f);
    const failedDeadline = performance.now() + 1_000;
    while (!config.resourceStore.readTask("work/resume-codex-goal")?.status.executionRetryAt && performance.now() < failedDeadline)
      await Bun.sleep(5);
    makeTaskRetryDue(config.resourceStore, "work/resume-codex-goal");
    await recoverInstalledAppTasks(bus);
    const deadline = performance.now() + 3_000;
    while (!readAcceptedRuntimeAttempt(config, "work/resume-codex-goal")?.acceptedResult && performance.now() < deadline) {
      await Bun.sleep(5);
    }

    const tree = readTaskSnapshot(config);
    expect(calls).toBe(2);
    expect(readAcceptedRuntimeAttempt(config, "work/resume-codex-goal")?.acceptedResult).toMatchObject({
      summary: "The same Task resumed and completed",
      facts: ["test:same-task-resumed"],
    });
    expect(Object.values(tree.attempts ?? {}).filter((attempt) => attempt.taskId === "work/resume-codex-goal")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: "failed", failureReason: "HandlerExecutionFailed" }),
        expect.objectContaining({ state: "completed" }),
      ]),
    );
  });

  it("schedules unexpected exact-task input without replacing outstanding waits", async () => {
    const f = fixture();
    const bus = eventBus();
    bus.setPersistenceSubscriber(new DbWriter(join(f.root, "state")).handler);
    const taskId = "work/open-waits";
    const conditions = [
      {
        id: "ci",
        type: "pipeline-run.state",
        subject: "pipeline-run:42",
        expected: "completed",
        owner: "app:ci",
      },
      {
        id: "review",
        type: "project.task.reconciled",
        subject: "task:review",
        expected: "done",
        owner: "app:review",
      },
    ];
    const batches: string[][] = [];
    await installAppTaskRuntimes({
      ...options(f, bus),
      executors: {
        waiting: async (attempt) => {
          batches.push(attempt.events.items.map((item) => item.event.type));
          if (batches.length === 2) {
            const newer = {
              type: "sample.update-during-attempt",
              source: "test",
              target: { appId: "sample", taskId },
              data: { revision: 3 },
            } as AgentEvent;
            Object.defineProperty(newer, EVENT_ROW_ID, { value: 1235 });
            expect(
              admitLoadedCanonicalAppTaskEvent({ bus, appId: "sample", event: newer, intent: null, targetedTaskId: taskId }),
            ).toMatchObject({ accepted: true });
          }
          return { state: "waiting", summary: "External facts still outstanding", facts: [], conditions };
        },
      },
      appRegistrySnapshot: {
        id: "boot:open-waits",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
    await attachLoadedAppTask({
      bus,
      appDir: f.appDir,
      appId: "sample",
      attachment: {
        kind: "desired",
        intent: {
          id: taskId,
          parentId: "operations",
          outcome: "Reconcile current facts",
          acceptance: ["Both facts verified"],
          agent: "sample-owner",
          executor: "waiting",
        },
      },
      idempotencyKey: "attach:open-waits",
      inputContext: {
        id: "request-open-waits",
        source: { kind: "human", id: "operator" },
        input: { kind: "sample", data: {} },
      },
    });
    const config = loadedTaskConfig(f);
    const waitForPass = async (count: number) => {
      const deadline = performance.now() + 3_000;
      while (
        (batches.length < count || readTaskSnapshot(config).resources?.[taskId]?.status.phase !== "waiting") &&
        performance.now() < deadline
      )
        await Bun.sleep(5);
      expect(batches).toHaveLength(count);
      expect(readTaskSnapshot(config).resources?.[taskId]?.status.phase).toBe("waiting");
    };
    await waitForPass(1);
    const before = readTaskSnapshot(config).conditions;
    const feedback = {
      type: "sample.unexpected-update",
      source: "test",
      owner: "agent:sample-owner",
      target: { appId: "sample", taskId },
      data: { revision: 2 },
    } as AgentEvent;
    Object.defineProperty(feedback, EVENT_ROW_ID, { value: 1234 });
    expect(
      admitLoadedCanonicalAppTaskEvent({ bus, appId: "sample", event: feedback, intent: null, targetedTaskId: taskId }),
    ).toMatchObject({ accepted: true });
    await waitForPass(3);
    expect(batches[1]).toEqual(["sample.unexpected-update"]);
    expect(batches[2]).toEqual(["sample.update-during-attempt"]);
    expect(readTaskSnapshot(config).conditions).toEqual(before);
    expect(readTaskSnapshot(config).resources?.[taskId]?.metadata.generation).toBe(1);
    expect(readTaskSnapshot(config).resources?.[taskId]?.status.conditionIds).toEqual(["ci", "review"]);
  });

  it("coalesces an exact-task event storm into bounded fresh reconciliations", async () => {
    const f = fixture();
    const bus = eventBus();
    let nextEventId = 1;
    bus.setPersistenceSubscriber((event) => {
      Object.defineProperty(event, EVENT_ROW_ID, { value: nextEventId++, configurable: true });
    });
    let calls = 0;
    const followUpBatchSizes: number[] = [];
    let releaseFirst = () => {};
    let announceFirst = () => {};
    const firstStarted = new Promise<void>((resolve) => {
      announceFirst = resolve;
    });
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    await installAppTaskRuntimes({
      ...options(f, bus),
      executors: {
        storm: async (attempt) => {
          calls += 1;
          if (calls === 1) {
            announceFirst();
            await firstBlocked;
          } else {
            followUpBatchSizes.push(
              attempt.events.items.filter((item) => item.event.type === "sample.feedback").length,
            );
          }
          return {
            state: "converged",
            summary: "Event storm was reconciled",
            facts: [`test:storm:${calls}`],
          };
        },
      },
      appRegistrySnapshot: {
        id: "boot:event-storm",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });

    await attachLoadedAppTask({
      bus,
      appDir: f.appDir,
      appId: "sample",
      attachment: {
        kind: "desired",
        intent: {
          id: "work/event-storm",
          parentId: "operations",
          outcome: "Reconcile every exact feedback event",
          acceptance: ["Every linked event is observed"],
          agent: "sample-owner",
          executor: "storm",
        },
      },
      idempotencyKey: "attach:event-storm",
      inputContext: {
        id: "request-event-storm",
        source: { kind: "human", id: "operator" },
        input: { kind: "sample", data: {} },
      },
    });

    await firstStarted;
    const admissions = [];
    for (let index = 0; index < 64; index++) {
      const feedback = {
        type: "sample.feedback",
        source: "test",
        owner: "agent:sample-owner",
        target: { appId: "sample", taskId: "work/event-storm" },
        data: { index },
      } as AgentEvent;
      // Model the durable EventHub boundary: persistence assigns the row id
      // before the exact Task route links and wakes the owner.
      Object.defineProperty(feedback, EVENT_ROW_ID, { value: nextEventId++, configurable: true });
      admissions.push(
        admitLoadedCanonicalAppTaskEvent({
          bus,
          appId: "sample",
          event: feedback,
          intent:
            index === 0
              ? {
                  id: "work/event-storm",
                  parentId: "operations",
                  outcome: "Incorrectly replace the existing goal from a feedback event",
                  acceptance: ["This replacement must be ignored"],
                  agent: "sample-owner",
                  executor: "storm",
                }
              : null,
          targetedTaskId: "work/event-storm",
        }),
      );
    }
    releaseFirst();
    expect(admissions).toHaveLength(64);
    expect(admissions.every((admission) => admission?.accepted && admission.route === "direct")).toBeTrue();

    const config = loadedTaskConfig(f);
    const deadline = performance.now() + 3_000;
    while (config.resourceStore.readTask("work/event-storm")?.status.phase !== "converged" && performance.now() < deadline)
      await Bun.sleep(5);

    expect(calls).toBe(3);
    expect(followUpBatchSizes).toEqual([32, 32]);
    expect(readAcceptedRuntimeAttempt(config, "work/event-storm")).toMatchObject({
      handler: "executor:storm",
      acceptedResult: { summary: "Event storm was reconciled", facts: ["test:storm:3"] },
    });
    expect(config.resourceStore.readTask("work/event-storm")?.spec.outcome).toBe(
      "Reconcile every exact feedback event",
    );
  });

  it("keeps task admission durable while paused without starting reconciliation", async () => {
    const f = fixture();
    const bus = eventBus();
    bus.setPersistenceSubscriber(new DbWriter(join(f.root, "state")).handler);
    activateTaskResources(
      appTaskTestContext({
        appDir: f.appDir,
        agent: "sample-owner",
        maxConcurrent: 1,
        lifecycle: "paused",
      }),
      join(f.root, "state"),
    );
    await installAppTaskRuntimes({
      ...options(f, bus),
      appRegistrySnapshot: {
        id: "boot:paused",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });

    const request: Readonly<AppInputContext> = {
      id: "request-paused",
      source: { kind: "human", id: "operator" },
      input: { kind: "sample", data: {} },
    };
    const attached = await attachLoadedAppTask({
      bus,
      appDir: f.appDir,
      appId: "sample",
      attachment: {
        kind: "desired",
        intent: {
          id: "work/paused-attachment",
          parentId: "operations",
          outcome: "Retain work while paused",
          acceptance: ["Work runs after resume"],
        },
      },
      idempotencyKey: "attach:paused",
      inputContext: request,
    });
    expect(attached.taskId).toBe("work/paused-attachment");

    const largePayload = "x".repeat(128 * 1024);
    const event = {
      type: "sample.work",
      source: "test",
      owner: "agent:sample-owner",
      timestamp: 1_787_500_000_000,
      data: { itemId: "paused-event", payload: largePayload },
    } as AgentEvent;
    Object.defineProperty(event, EVENT_ROW_ID, { value: 42, configurable: true });
    expect(
      admitLoadedCanonicalAppTaskEvent({
        bus,
        appId: "sample",
        event,
        intent: {
          id: "work/paused-event",
          parentId: "operations",
          outcome: "Retain event work while paused",
          acceptance: ["Work runs after resume"],
        },
      }),
    ).toMatchObject({ accepted: true, route: "direct" });
    expect(readLoadedAppTaskView({ bus, appDir: f.appDir, taskId: attached.taskId })).toMatchObject({
      id: "work/paused-attachment",
      status: "pending",
    });
    expect(readLoadedAppTaskView({ bus, appDir: f.appDir, taskId: "work/paused-event" })).toMatchObject({
      id: "work/paused-event",
      status: "pending",
    });
    const persisted = readTaskSnapshot(
      appTaskContext({
        appDir: f.appDir,
        projectDir: f.appDir,
        agent: "sample-owner",
        maxConcurrent: 1,
        resourceStore: AppTaskResourceStore.activeFromDb(getDb(join(f.root, "state")), "sample")!,
      }),
      { taskIds: ["work/paused-event"] },
    ).taskTriggers?.["work/paused-event"]?.event;
    expect(persisted).toMatchObject({
      type: "sample.work",
      eventId: 42,
      timestamp: 1_787_500_000_000,
      data: { itemId: "paused-event", payload: largePayload },
    });
    expect(persisted).not.toHaveProperty("payload");
    expect(JSON.stringify(persisted).split(largePayload).length - 1).toBe(1);
  });

  it("persists WorkspaceFinalizationFailed when finalizing a waiting workspace fails", async () => {
    const f = fixture();
    const bus = eventBus();
    let nextEventId = 1;
    bus.setPersistenceSubscriber((event) => {
      Object.defineProperty(event, EVENT_ROW_ID, { value: nextEventId++, configurable: true });
    });
    const wsMeta = {
      kind: "task-worktree" as const,
      path: f.appDir,
      branch: "task/ws-finalize-fail",
      baseRef: "main",
      baseCommit: "0000000",
      headCommit: "0000000",
      disposition: "active" as const,
    };
    const def = defineApp({
      ...definition(),
      workspace: { kind: "git", localPath: ".", branch: "main" },
    });
    await installAppTaskRuntimes({
      ...options(f, bus),
      workspaces: {
        async prepare() {
          return { cwd: f.appDir, metadata: { ...wsMeta } };
        },
        async inspect() {
          return { ok: true, headCommit: "0000000", dirty: false };
        },
        async finalize(_prepared, outcome) {
          if (outcome === "waiting") throw new Error("synthetic waiting workspace finalization error");
          return { ok: true, metadata: { ...wsMeta, disposition: "retained-for-recovery" } };
        },
      },
      executors: {
        waiter: async () => ({
          state: "waiting",
          summary: "Waiting for next check",
          facts: [],
          reviewAt: Date.now() + 60_000,
        }),
      },
      appRegistrySnapshot: {
        id: "boot:ws-finalize-fail",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: def }],
      },
    });
    await attachLoadedAppTask({
      bus,
      appDir: f.appDir,
      appId: "sample",
      attachment: {
        kind: "desired",
        intent: {
          id: "work/ws-finalize-fail",
          parentId: "operations",
          outcome: "Wait after workspace work",
          acceptance: ["Done"],
          agent: "sample-owner",
          executor: "waiter",
        },
      },
      idempotencyKey: "attach:ws-finalize-fail",
      inputContext: {
        id: "request-ws-finalize-fail",
        source: { kind: "human", id: "operator" },
        input: { kind: "sample", data: {} },
      },
    });
    const config = loadedTaskConfig(f);
    const deadline = performance.now() + 3_000;
    while (
      Object.values(readTaskSnapshot(config).attempts ?? {}).filter((a) => a.state === "failed").length === 0 &&
      performance.now() < deadline
    ) {
      await Bun.sleep(10);
    }
    const attempts = Object.values(readTaskSnapshot(config).attempts ?? {});
    expect(attempts).toContainEqual(
      expect.objectContaining({
        taskId: "work/ws-finalize-fail",
        state: "failed",
        failureReason: "WorkspaceFinalizationFailed",
      }),
    );
  });

  it.each(["converged", "waiting"] as const)(
    "separates App action rejections from Host settlement storage failures on %s results through collectors",
    async (resultState) => {
      const settlementSql = HOST_HARNESS_METRICS.find((m) => m.id === "host.settlement_integrity_ratio")!.sourceQuery!;
      const burdenSql = HOST_HARNESS_METRICS.find((m) => m.id === "host.harness_burden_ratio")!.sourceQuery!;
      const appFailureSql = buildAppEvolutionMetrics("sample", "sample-owner").find(
        (m) => m.id === "sample.failure_ratio_24h",
      )!.sourceQuery!;

      // Case A: Invalid App action (self-unblock) on converged/waiting -> HandlerResultInvalid -> App failure, NOT Host defect.
      const fApp = fixture();
      const busApp = eventBus();
      let nextAppEventId = 1;
      busApp.setPersistenceSubscriber((event) => {
        Object.defineProperty(event, EVENT_ROW_ID, { value: nextAppEventId++, configurable: true });
      });
      await installAppTaskRuntimes({
        ...options(fApp, busApp),
        executors: {
          "bad-action": async (attempt) => ({
            state: resultState,
            summary: "Invalid self-unblock action",
            facts: ["fixture:draft"],
            ...(resultState === "waiting" ? { reviewAt: Date.now() + 60_000 } : {}),
            actions: [
              {
                kind: "unblock-task",
                taskId: attempt.task.id,
                expectedGeneration: attempt.task.generation,
                reason: "Self unblock",
              },
            ],
          }),
        },
        appRegistrySnapshot: {
          id: `boot:bad-action-${resultState}`,
          generation: 1,
          entries: [{ appDir: fApp.appDir, definition: definition() }],
        },
      });
      await attachLoadedAppTask({
        bus: busApp,
        appDir: fApp.appDir,
        appId: "sample",
        attachment: {
          kind: "desired",
          intent: {
            id: `work/bad-action-${resultState}`,
            parentId: "operations",
            outcome: "Reject invalid action",
            acceptance: ["Done"],
            agent: "sample-owner",
            executor: "bad-action",
          },
        },
        idempotencyKey: `attach:bad-action-${resultState}`,
        inputContext: {
          id: `req-bad-action-${resultState}`,
          source: { kind: "human", id: "operator" },
          input: { kind: "sample", data: {} },
        },
      });
      const cfgApp = loadedTaskConfig(fApp);
      const deadlineApp = performance.now() + 3_000;
      while (
        Object.values(readTaskSnapshot(cfgApp).attempts ?? {}).filter((a) => a.state === "failed").length === 0 &&
        performance.now() < deadlineApp
      ) {
        await Bun.sleep(10);
      }
      expect(Object.values(readTaskSnapshot(cfgApp).attempts ?? {})).toContainEqual(
        expect.objectContaining({
          taskId: `work/bad-action-${resultState}`,
          state: "failed",
          failureReason: "HandlerResultInvalid",
        }),
      );
      const appDb = cfgApp.resourceStore.db;
      expect(appDb.prepare(settlementSql).get()).toMatchObject({ value: null, sampleSize: 0 });
      expect(appDb.prepare(burdenSql).get()).toMatchObject({ value: 0, sampleSize: 1 });
      expect(appDb.prepare(appFailureSql).get()).toMatchObject({ value: 1, sampleSize: 1 });

      // Case B: Host storage exception during settlement on converged/waiting -> HandlerResultSettlementFailed -> Host defect, NOT App failure.
      const fHost = fixture();
      const busHost = eventBus();
      let nextHostEventId = 1;
      busHost.setPersistenceSubscriber((event) => {
        Object.defineProperty(event, EVENT_ROW_ID, { value: nextHostEventId++, configurable: true });
      });
      await installAppTaskRuntimes({
        ...options(fHost, busHost),
        executors: {
          "good-result": async () => ({
            state: resultState,
            summary: "Valid handler output",
            facts: ["fixture:valid"],
            ...(resultState === "waiting" ? { reviewAt: Date.now() + 60_000 } : {}),
          }),
        },
        appRegistrySnapshot: {
          id: `boot:host-settle-err-${resultState}`,
          generation: 1,
          entries: [{ appDir: fHost.appDir, definition: definition() }],
        },
      });
      const cfgHost = loadedTaskConfig(fHost);
      cfgHost.resourceStore.db.exec(`
        CREATE TEMP TRIGGER reject_settlement_${resultState} BEFORE UPDATE ON app_tasks
        WHEN NEW.phase IN ('converged', 'waiting')
        BEGIN SELECT RAISE(ABORT, 'synthetic sqlite settlement failure'); END;
      `);
      await attachLoadedAppTask({
        bus: busHost,
        appDir: fHost.appDir,
        appId: "sample",
        attachment: {
          kind: "desired",
          intent: {
            id: `work/host-settle-err-${resultState}`,
            parentId: "operations",
            outcome: "Settle valid output",
            acceptance: ["Done"],
            agent: "sample-owner",
            executor: "good-result",
          },
        },
        idempotencyKey: `attach:host-settle-err-${resultState}`,
        inputContext: {
          id: `req-host-settle-err-${resultState}`,
          source: { kind: "human", id: "operator" },
          input: { kind: "sample", data: {} },
        },
      });
      const deadlineHost = performance.now() + 3_000;
      while (
        Object.values(readTaskSnapshot(cfgHost).attempts ?? {}).filter((a) => a.state === "failed").length === 0 &&
        performance.now() < deadlineHost
      ) {
        await Bun.sleep(10);
      }
      expect(Object.values(readTaskSnapshot(cfgHost).attempts ?? {})).toContainEqual(
        expect.objectContaining({
          taskId: `work/host-settle-err-${resultState}`,
          state: "failed",
          failureReason: "HandlerResultSettlementFailed",
        }),
      );
      const hostDb = cfgHost.resourceStore.db;
      expect(hostDb.prepare(settlementSql).get()).toMatchObject({ value: 0, sampleSize: 1 });
      expect(hostDb.prepare(burdenSql).get()).toMatchObject({ value: 1, sampleSize: 1 });
      expect(hostDb.prepare(appFailureSql).get()).toMatchObject({ value: null, sampleSize: 0 });
    },
  );

});

// This exercises the production attempt boundary: persisted waits, generated
// dependency echoes, and owner-authored deltas all meet in attempt-runner.
describe("dependency Condition specification updates", () => {
  it("keeps requested action updates through generated echoes and new input without timer-driven attempts", async () => {
    setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    const f = fixture();
    const bus = eventBus();
    const taskId = "work/dependency-cadence";
    const requestId = "appdep_cadence";
    const original = {
      id: `app-request:${requestId}`,
      type: "app.dependency.updated",
      subject: `id:${requestId}`,
      expected: { field: "status", equals: "done" },
      owner: "app:sample",
    };
    const peer = {
      id: "human:decision",
      type: "sample.decision",
      subject: "id:human-decision",
      expected: true,
      owner: "human:operator",
    };
    let calls = 0;
    const { installed } = await installAppTaskRuntimes({
      ...options(f, bus),
      installControllers: false,
      executors: {
        worker: async (attempt) => {
          calls++;
          const completed = attempt.events.items.some(
            ({ event }) =>
              event.type === "app.dependency.updated" && event.data.id === requestId && event.data.status === "done",
          );
          if (completed) {
            return { state: "converged", summary: "Exact dependency feedback reviewed", facts: ["review:complete"] };
          }
          if (calls > 1) return { state: "waiting", summary: "Existing obligations remain", facts: [] };
          return {
            state: "waiting",
            summary: "Dependency cannot progress for an hour",
            facts: [],
            requests: [
              { id: requestId, appId: "sample", taskId: "review/current", input: { kind: "review", data: {} } },
            ],
            conditions: [{ ...original, requestedAction: "Review the completed result" }, { requestId: requestId, progress: "immediate" as const }],
          };
        },
      },
      appRegistrySnapshot: {
        id: "dependency-cadence",
        generation: 1,
        entries: [
          {
            appDir: f.appDir,
            definition: { ...definition(), task: () => ({ kind: "existing", taskId: "review/current" }) },
          },
        ],
      },
    });
    const config = loadedTaskConfig(f);
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: {
        id: taskId,
        parentId: "operations",
        outcome: "Wait economically without hiding other obligations",
        acceptance: ["All obligations observed"],
        executor: "worker",
      },
    });
    createAppInboxItem(getDb(join(f.root, "state")), {
      id: requestId,
      appId: "sample",
      targetTaskId: "review/current",
      creator: { appId: "sample", taskId },
      source: { kind: "app", id: "sample" },
      input: { kind: "review", data: {} },
      idempotencyKey: `task-dependency:sample:${taskId}:1:review:existing`,
      now: Date.now(),
    });
    const initial = claimObservedAppTask(config, { taskId, appAgent: "sample-owner", handler: "auto" });
    if (initial.kind !== "claimed") throw new Error("initial claim failed");
    expect(
      deferAppTask(config, initial, {
        disposition: "waiting",
        summary: "Initial dependency wait",
        conditions: [original, peer],
      }).status,
    ).toBe("applied");
    const before = readTaskSnapshot(config).conditions;
    const run = () =>
      reconcileLoadedAppTaskOnce({
        bus,
        appId: "sample",
        taskId,
        dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
      });

    recordAppTaskTrigger(config, taskId, { type: "sample.owner-review", eventId: 1001 });
    await run();
    let after = readTaskSnapshot(config);
    expect(after.conditions?.[original.id]?.spec.requestedAction).toBe("Review the completed result");
    expect(after.conditions?.[peer.id]).toEqual(before?.[peer.id]);

    setSystemTime(new Date("2030-01-02T00:00:00.000Z"));
    await run();
    expect(calls).toBe(1);
    expect(readTaskSnapshot(config).conditions).toEqual(after.conditions);
    recordAppTaskTrigger(config, taskId, { type: "sample.owner-review", eventId: 1002 });
    await run();
    after = readTaskSnapshot(config);
    expect(calls).toBe(2);
    expect(after.resources?.[taskId]?.status.phase).toBe("waiting");
    expect(after.conditions?.[original.id]?.spec.requestedAction).toBe("Review the completed result");
    expect(after.resources?.[taskId]?.status.conditionIds).toEqual([original.id, peer.id]);

    const feedback = {
      type: "app.dependency.updated",
      source: "app-inbox:sample",
      owner: "app:sample",
      data: { kind: "app", id: requestId, status: "done", summary: "Review complete" },
    } as AgentEvent;
    Object.defineProperty(feedback, EVENT_ROW_ID, { value: 1003 });
    expect(
      admitStandaloneCanonicalAppTaskEvent({
        descriptor: installed[0]!,
        event: feedback,
        intent: null,
        conditionTaskIds: [taskId],
      }),
    ).toMatchObject({ delivery: { accepted: true }, taskIds: [taskId] });
    await run();
    expect(calls).toBe(3);
    expect(readAcceptedRuntimeAttempt(config, taskId)?.acceptedResult).toMatchObject({
      state: "converged",
      summary: "Exact dependency feedback reviewed",
    });
    const completed = readTaskSnapshot(config);
    expect(completed.resources?.[taskId]?.status.conditionIds).toContain(peer.id);
    expect(completed.conditions?.[peer.id]?.spec).toEqual({
      type: peer.type,
      subject: peer.subject,
      expected: peer.expected,
      owner: peer.owner,
    });
    expect(completed.conditions?.[peer.id]?.status.state).toBe("unknown");
  });

  it.each(["type", "subject", "expected"] as const)(
    "rejects a same-ID dependency %s conflict at the attempt boundary",
    async (conflict) => {
      const f = fixture();
      const bus = eventBus();
      let dependencyRequests = 0;
      bus.subscribe((event) => {
        if (event.type === "app.input.requested") dependencyRequests++;
      });
      const taskId = `work/dependency-conflict-${conflict}`;
      const original = {
        id: `app-request:appdep_conflict_${conflict}`,
        type: "app.dependency.updated",
        subject: `id:appdep_conflict_${conflict}`,
        expected: { field: "status", equals: "done" },
        owner: "app:sample",
      };
      const changed =
        conflict === "type"
          ? { type: "sample.other" }
          : conflict === "subject"
            ? { subject: "id:other" }
            : { expected: { field: "status", equals: "blocked" } };
      await installAppTaskRuntimes({
        ...options(f, bus),
        installControllers: false,
        executors: {
          worker: async () => ({
            state: "waiting",
            summary: "Invalid retarget",
            facts: [],
            requests: [{ id: "must-not-publish", appId: "sample", input: { kind: "review", data: {} } }],
            conditions:
              [{ ...original, ...changed }, { requestId: "must-not-publish", progress: "immediate" as const }],
          }),
        },
        appRegistrySnapshot: {
          id: `dependency-conflict-${conflict}`,
          generation: 1,
          entries: [
            {
              appDir: f.appDir,
              definition: { ...definition(), task: () => ({ kind: "existing", taskId: "review/current" }) },
            },
          ],
        },
      });
      const config = loadedTaskConfig(f);
      observeAppTaskIntent(config, {
        appAgent: "sample-owner",
        intent: {
          id: taskId,
          parentId: "operations",
          outcome: "Keep exact dependency identity",
          acceptance: ["Exact wait retained"],
          executor: "worker",
        },
      });
      const initial = claimObservedAppTask(config, { taskId, appAgent: "sample-owner", handler: "auto" });
      if (initial.kind !== "claimed") throw new Error("initial claim failed");
      deferAppTask(config, initial, { disposition: "waiting", summary: "Initial wait", conditions: [original] });
      recordAppTaskTrigger(config, taskId, { type: "sample.owner-review", eventId: 1100 });
      await reconcileLoadedAppTaskOnce({
        bus,
        appId: "sample",
        taskId,
        dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
      });
      expect(readTaskSnapshot(config).conditions?.[original.id]?.spec).toEqual({
        type: original.type,
        subject: original.subject,
        expected: original.expected,
        owner: original.owner,
      });
      expect(config.resourceStore.readTask(taskId)?.status).toMatchObject({
        phase: "pending",
        summary: `Handler result was rejected: Task result conflicts with existing Condition ${original.id}`,
      });
      expect(dependencyRequests).toBe(0);
    },
  );

  it("does not apply a compatible Condition update from a stale generation", async () => {
    const f = fixture();
    const bus = eventBus();
    const taskId = "work/stale-condition-update";
    const original = {
      id: "app-request:appdep_stale",
      type: "app.dependency.updated",
      subject: "id:appdep_stale",
      expected: { field: "status", equals: "done" },
      owner: "app:sample",
    };
    let config: AppTaskContext;
    await installAppTaskRuntimes({
      ...options(f, bus),
      installControllers: false,
      executors: {
        worker: async () => {
          const current = readAppTaskIntent(config, taskId)!;
          observeAppTaskIntent(config, {
            appAgent: "sample-owner",
            intent: { ...current, outcome: "Revised current generation" },
          });
          return {
            state: "waiting",
            summary: "Stale requested action proposal",
            facts: [],
            conditions: [{ ...original, requestedAction: "Stale proposed action" }],
          };
        },
      },
      appRegistrySnapshot: {
        id: "stale-condition-update",
        generation: 1,
        entries: [{ appDir: f.appDir, definition: definition() }],
      },
    });
    config = loadedTaskConfig(f);
    observeAppTaskIntent(config, {
      appAgent: "sample-owner",
      intent: {
        id: taskId,
        parentId: "operations",
        outcome: "Original generation",
        acceptance: ["Current result only"],
        executor: "worker",
      },
    });
    const initial = claimObservedAppTask(config, { taskId, appAgent: "sample-owner", handler: "auto" });
    if (initial.kind !== "claimed") throw new Error("initial claim failed");
    deferAppTask(config, initial, { disposition: "waiting", summary: "Initial wait", conditions: [original] });
    recordAppTaskTrigger(config, taskId, { type: "sample.owner-review", eventId: 1200 });
    await reconcileLoadedAppTaskOnce({
      bus,
      appId: "sample",
      taskId,
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
    });
    expect(config.resourceStore.readTask(taskId)).toMatchObject({
      metadata: { generation: 2 },
      spec: { outcome: "Revised current generation" },
    });
    expect(readTaskSnapshot(config).conditions?.[original.id]?.spec.requestedAction).toBeUndefined();
  });

  it.each([
    ["legacy report remains nonclosing", undefined, "idle"],
    ["finite-done report closes", "finite-done", "closed"],
  ] as const)(
    "reopening a retained pendingSettlement checkpoint settles the saved report without re-executing the executor: %s",
    async (_case, hostCompletion, expectedStatus) => {
      const f = fixture();
      let bus = eventBus();
      let executions = 0;
      const install = async () => {
        await installCoreTaskRuntimes({
          ...options(f, bus),
          installControllers: false,
          appRegistrySnapshot: { id: "checkpoint-test", generation: 1, entries: [{ appDir: f.appDir, definition: definition() }] },
          executors: {
            verify: async () => {
              executions++;
              return { state: "converged", summary: "Completed once", facts: ["test:once"], result: { answer: 42 } };
            },
          },
        });
      };
      await install();
      const config = loadedTaskConfig(f);
      const admissionKey = `checkpoint-${hostCompletion ?? "legacy"}`;
      const { taskId } = admitTaskInput(config, {
        appId: "sample",
        creator: { appId: "sample" },
        attachment: {
          kind: "desired",
          intent: {
            id: `work/checkpoint-${hostCompletion ?? "legacy"}`,
            parentId: "operations",
            outcome: "Verify once",
            acceptance: ["Produce answer 42"],
            executor: "verify",
          },
        },
        idempotencyKey: admissionKey,
        inputContext: { id: "in-1", source: { kind: "human", id: "user" }, input: { kind: "ask", data: {} } },
      });
      const claim = claimObservedAppTask(config, { taskId, appAgent: "sample-owner", handler: "executor:verify" });
      if (claim.kind !== "claimed") throw new Error("expected claimed attempt");
      const attempt = config.resourceStore.readAttempt(claim.attemptId)!;
      const resource = config.resourceStore.readTask(taskId)!;
      attempt.pendingSettlement = {
        claim,
        report: {
          handlerResult: {
            state: "converged",
            summary: "Saved before upgrade",
            facts: ["test:saved"],
            actions: [],
            inputKeys: [admissionKey],
            result: { answer: 42 },
          },
          runId: "saved-run",
          ...(hostCompletion ? { hostCompletion } : {}),
        },
        acceptanceBasis: { method: "executor", evidence: ["test:saved"] },
      };
      delete attempt.lease;
      resource.status.phase = "waiting";
      config.resourceStore.db
        .prepare("UPDATE app_task_attempts SET attempt_json = ?, lease_until = NULL WHERE app_id = ? AND attempt_id = ?")
        .run(JSON.stringify(attempt), "sample", claim.attemptId);
      config.resourceStore.db
        .prepare("UPDATE app_tasks SET phase = 'waiting', ready = 1, changed = 0, next_check_at = 1, resource_json = ? WHERE app_id = ? AND task_id = ?")
        .run(JSON.stringify(resource), "sample", taskId);

      closeDb(join(f.root, "state"));
      bus = eventBus();
      await installCoreTaskRuntimes({
        ...options(f, bus),
        installControllers: false,
        appRegistrySnapshot: { id: "checkpoint-test", generation: 1, entries: [{ appDir: f.appDir, definition: definition() }] },
        executors: {
          verify: async () => {
            executions++;
            throw new Error("Completed checkpoint must not re-execute");
          },
        },
      });
      const reconcile = () => reconcileLoadedAppTaskOnce({
        bus,
        appId: "sample",
        taskId,
        dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
      });
      await reconcile();
      expect(executions).toBe(0);
      const reopened = loadedTaskConfig(f);
      const settled = reopened.resourceStore.readTask(taskId)!;
      expect(settled.status.phase).toBe("converged");
      expect(settled.status.result).toEqual({ answer: 42 });
      expect(readLoadedAppTaskView({ bus, appDir: f.appDir, taskId })).toMatchObject({
        status: expectedStatus,
        result: { answer: 42 },
        acceptedAttempt: { id: claim.attemptId },
      });
      expect(reopened.resourceStore.readAttempt(claim.attemptId)?.pendingSettlement).toBeUndefined();
      if (hostCompletion) {
        expect(reopened.resourceStore.readCancellation(taskId)).toMatchObject({
          kind: "closed",
          acceptedResultAttemptId: claim.attemptId,
          decidedBy: { kind: "host-execution" },
        });
      } else {
        expect(reopened.resourceStore.readCancellation(taskId)).toBeNull();
      }

      await reconcile();
      expect(executions).toBe(0);
      expect(reopened.resourceStore.readTask(taskId)?.status).toMatchObject({
        phase: "converged",
        result: { answer: 42 },
        observedAttemptId: claim.attemptId,
      });
      expect(readLoadedAppTaskView({ bus, appDir: f.appDir, taskId })?.status).toBe(expectedStatus);
    },
  );

  it("refuses cross-process recovery and claim replacement while a sessionless executor process is still alive", async () => {
    const f = fixture();
    const bus = eventBus();
    await installCoreTaskRuntimes({
      ...options(f, bus),
      installControllers: false,
      appRegistrySnapshot: { id: "live-owner-test", generation: 1, entries: [{ appDir: f.appDir, definition: definition() }] },
    });
    const config = loadedTaskConfig(f);
    const { taskId } = admitTaskInput(config, {
      appId: "sample",
      attachment: {
        kind: "desired",
        intent: {
          id: "work/sessionless-live",
          parentId: "operations",
          outcome: "Run sessionless work",
          acceptance: ["Do not run twice concurrently"],
          executor: "verify",
        },
      },
      idempotencyKey: "sessionless-1",
      inputContext: { id: "in-live", source: { kind: "human", id: "user" }, input: { kind: "ask", data: {} } },
    });

    const child = spawn(
      process.execPath,
      [
        "-e",
        `
          import { currentProcessInstance } from "./src/lib/process-identity.ts";
          console.log(JSON.stringify(currentProcessInstance()));
          setInterval(() => {}, 1000);
        `,
      ],
      { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      const line = await new Promise<string>((resolve, reject) => {
        let out = "";
        child.stdout.on("data", (chunk) => {
          out += String(chunk);
          if (out.includes("\n")) resolve(out.trim());
        });
        child.on("error", reject);
      });
      const childProcess = JSON.parse(line);
      const claim = claimObservedAppTask(config, { taskId, appAgent: "sample-owner", handler: "executor:verify" });
      if (claim.kind !== "claimed") throw new Error("expected initial claim");
      const attempt = config.resourceStore.readAttempt(claim.attemptId)!;
      attempt.runtimeId = "external-worker-runtime";
      attempt.lease = {
        id: attempt.lease!.id,
        version: attempt.lease!.version,
        lastActivityAt: new Date(Date.now() - 600_000).toISOString(),
        expiresAt: new Date(Date.now() - 300_000).toISOString(),
        runtimeId: "external-worker-runtime",
        ownerProcess: childProcess,
      };
      config.resourceStore.db
        .prepare("UPDATE app_task_attempts SET attempt_json = ?, lease_until = ? WHERE app_id = ? AND attempt_id = ?")
        .run(JSON.stringify(attempt), Date.now() - 300_000, "sample", claim.attemptId);
      config.resourceStore.db
        .prepare("UPDATE app_tasks SET lease_until = ? WHERE app_id = ? AND task_id = ?")
        .run(Date.now() - 300_000, "sample", taskId);

      // Even though the lease timestamp is expired and there is no sessionId,
      // the external owner process is still alive: recovery and claim must refuse to preempt it.
      expect(recoverableAppTaskAttempts(config, Date.now(), true, [taskId])).toEqual([]);
      expect(
        claimObservedAppTask(config, {
          taskId,
          appAgent: "sample-owner",
          handler: "executor:verify",
          reason: `attempt-recovery:${taskId}`,
        }),
      ).toEqual({ kind: "busy", taskId, attemptId: claim.attemptId });

      // Once the external process exits, recovery and claim replacement succeed.
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("close", resolve));
      expect(recoverableAppTaskAttempts(config, Date.now(), true, [taskId])).toHaveLength(1);
      const replaced = claimObservedAppTask(config, {
        taskId,
        appAgent: "sample-owner",
        handler: "executor:verify",
        reason: `attempt-recovery:${taskId}`,
      });
      expect(replaced.kind).toBe("claimed");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });

  it("drains persisted Bash process groups from all parallel helper sessions before replacing a dead worker attempt", async () => {
    const f = fixture();
    const bus = eventBus();
    const stateDir = join(f.root, "state");
    await installCoreTaskRuntimes({
      ...options(f, bus),
      installControllers: false,
      appRegistrySnapshot: { id: "parallel-helper-crash", generation: 1, entries: [{ appDir: f.appDir, definition: definition() }] },
    });
    const config = loadedTaskConfig(f);
    const { taskId } = admitTaskInput(config, {
      appId: "sample",
      attachment: {
        kind: "desired",
        intent: {
          id: "work/parallel-helpers",
          parentId: "operations",
          outcome: "Drain every helper before replacement",
          acceptance: ["Both helper process groups exit before replacement"],
          executor: "verify",
        },
      },
      idempotencyKey: "parallel-helpers-1",
      inputContext: { id: "in-ph", source: { kind: "human", id: "user" }, input: { kind: "ask", data: {} } },
    });
    const claim = claimObservedAppTask(config, { taskId, appAgent: "sample-owner", handler: "executor:verify" });
    if (claim.kind !== "claimed") throw new Error("expected initial claim");
    const binding = {
      appId: "sample",
      taskId,
      generation: claim.generation,
      attemptId: claim.attemptId,
    };

    const { upsertSession } = await import("../../../lib/db/sessions.ts");
    const { addSessionBashProcessGroup, readSessionBashProcessGroups, ensureSessionDir, writeSessionMeta } = await import("../../../lib/persistence.ts");
    const { createTaskSessionRecovery } = await import("../../adapters/executors/session-recovery.ts");
    const { SubagentManager } = await import("../../../lib/manager.ts");

    const children = ["helper-alpha", "helper-beta"].map((sessionId) => {
      const child = spawn(
        process.execPath,
        ["-e", "console.log(\"ready\"); setInterval(() => {}, 1000);"],
        { cwd: process.cwd(), detached: true, stdio: ["ignore", "pipe", "pipe"] },
      );
      return { sessionId, child };
    });

    try {
      for (const { sessionId, child } of children) {
        await new Promise<void>((resolve, reject) => {
          child.stdout.once("data", () => resolve());
          child.once("error", reject);
        });
        ensureSessionDir(stateDir, sessionId);
        writeSessionMeta(stateDir, sessionId, {
          agent: "sample-owner",
          task: "helper work",
          status: "running",
          startedAt: 1,
          taskBinding: binding,
        });
        upsertSession(stateDir, {
          sessionId,
          agent: "sample-owner",
          task: "helper work",
          status: "running",
          startedAt: 1,
          taskBinding: binding,
        });
        addSessionBashProcessGroup(stateDir, sessionId, child.pid!);
        associateAppTaskSession(config, binding, sessionId);
      }

      // Simulate worker crash: external runtimeId with dead ownerProcess
      const attempt = config.resourceStore.readAttempt(claim.attemptId)!;
      attempt.runtimeId = "dead-worker-runtime";
      attempt.lease = {
        ...attempt.lease!,
        runtimeId: "dead-worker-runtime",
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
        ownerProcess: { pid: 999999, processIdentity: "dead-proc", startTimeTicks: "1" },
      };
      config.resourceStore.db
        .prepare("UPDATE app_task_attempts SET attempt_json = ? WHERE app_id = ? AND attempt_id = ?")
        .run(JSON.stringify(attempt), "sample", claim.attemptId);

      // Even though associateAppTaskSession was called twice (leaving attempt.sessionId = "helper-beta"),
      // attempt.sessionIds and the SQL sessions index retain BOTH "helper-alpha" and "helper-beta".
      expect(attempt.sessionId).toBe("helper-beta");
      expect(attempt.sessionIds).toEqual(["helper-alpha", "helper-beta"]);

      const recovery = createTaskSessionRecovery({
        persistDir: stateDir,
        manager: new SubagentManager({ persistDir: stateDir }),
        bus,
      });
      await closeInstalledAppTaskRuntimes(bus);
      await installCoreTaskRuntimes({
        ...options(f, bus),
        installControllers: false,
        sessions: recovery,
        appRegistrySnapshot: { id: "parallel-helper-crash-2", generation: 1, entries: [{ appDir: f.appDir, definition: definition() }] },
        executors: {
          verify: async () => ({ state: "converged", summary: "Recovered after draining both helpers", facts: ["drained"] }),
        },
      });
      await reconcileLoadedAppTaskOnce({
        bus,
        appId: "sample",
        taskId,
        dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
      });

      for (const { sessionId, child } of children) {
        expect(readSessionBashProcessGroups(stateDir, sessionId)).toEqual([]);
        expect(() => process.kill(child.pid!, 0)).toThrow();
      }
      expect(loadedTaskConfig(f).resourceStore.readTask(taskId)?.status.phase).toBe("converged");
    } finally {
      for (const { child } of children) {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch { /* already dead */ }
      }
    }
  });
});
