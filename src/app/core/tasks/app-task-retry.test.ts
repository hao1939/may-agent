import { afterEach, expect, it, setSystemTime, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineApp, Type } from "@may-agent/sdk/app";
import { EventBus } from "../events/bus.js";
import { runTaskAttempt } from "./attempt-runner.js";
import type { TaskAgentInput } from "./execution.js";
import { matchingAppTaskConditionTaskIds, trackAppTaskConditionEventForTasks } from "./app-task-condition-tracker.js";
import { AppTaskResourceStore } from "../state/app-task-resource-store.js";
import { readRuntimeTaskView } from "../reads/app-read.js";
import { admitTaskInput } from "../state/inbox.js";
import { HostCapacity } from "../scheduling/host-capacity.js";
import { AppTaskController } from "./controller.js";
import { AppTaskRecoveryScheduler } from "./app-task-recovery.js";
import { appTaskTestContext } from "./app-task-test-support.js";
import {
  appTaskContext,
  recordAppTaskAttemptSession,
  claimObservedAppTask,
  cancelAppTask,
  completeAppTask,
  deferAppTask,
  failAppTaskAttempt,
  observeAppTaskIntent,
  readAppTaskAdmissionOutcome,
  recordAppTaskTrigger,
  retryFailedAppTask,
  reportAppTaskFailure,
  releaseStaleAppTaskResult,
  stopAppTaskAttempt,
  listRunnableAppTaskIds,
} from "./app-task-reconciler.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  setSystemTime();
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

function fixture(maxConsecutiveFailures?: number | "unlimited") {
  const root = mkdtempSync(join(tmpdir(), "may-durable-retry-"));
  const databasePath = join(root, "host.sqlite");
  let config = appTaskTestContext({ appDir: root, agent: "owner", databasePath,
    tree: { root_task_id: "root", groups: { root: { id: "root", parent_id: null, owner: "owner" } } } });
  config.maxConsecutiveFailures = maxConsecutiveFailures;
  cleanup.push(() => { config.resourceStore.close(); rmSync(root, { recursive: true, force: true }); });
  const intent = { id: "work", parentId: "root", outcome: "Read the measurement", acceptance: ["Return observed value"] };
  observeAppTaskIntent(config, { intent, appAgent: "owner" });
  admitTaskInput(config, { appId: "sample", attachment: { kind: "existing", taskId: "work" },
    idempotencyKey: "ask:measure", inputContext: { id: "measure", source: { kind: "app", id: "caller" },
      input: { kind: "measure", data: { sample: "one" } } } });
  return {
    get config() { return config; }, intent, databasePath,
    claim(handler = "agent") {
      const claim = claimObservedAppTask(config, { taskId: "work", appAgent: "owner", handler });
      if (claim.kind !== "claimed") throw new Error(`Expected claim, got ${claim.kind}`);
      return claim;
    },
    reopen() {
      config.resourceStore.close();
      config = appTaskContext({ appDir: root, projectDir: root, agent: "owner",
        maxConsecutiveFailures,
        resourceStore: AppTaskResourceStore.openStandalone(databasePath, "sample") });
    },
  };
}

it("keeps spent calls across retry, restart and a different input's answer until full settlement", () => {
  const f = fixture();
  const reserve = (claim: ReturnType<typeof f.claim>) =>
    f.config.resourceStore.reserveModelCall(claim.taskId, claim.generation, claim.attemptId, 2);
  const first = f.claim();
  expect(reserve(first)).toBe(true);
  reportAppTaskFailure(f.config, first, { summary: "Unavailable", facts: ["offline"] });
  setSystemTime(f.config.resourceStore.readTask("work")!.status.executionRetryAt!);
  f.reopen();
  const second = f.claim();
  expect(() => reserve(first)).toThrow("no longer current");
  expect(reserve(second)).toBe(true);
  deferAppTask(f.config, second, { disposition: "waiting", summary: "Check later", reviewAt: Date.now() + 60000 });
  admitHuman(f);
  const other = f.claim();
  expect(reserve(other)).toBe(false);
  completeAppTask(f.config, other, { summary: "Answered only the new input" });
  f.reopen();
  setSystemTime(Date.now() + 60001);
  const due = f.claim();
  expect(reserve(due)).toBe(false);
  completeAppTask(f.config, due, { summary: "Original answered" });
  admitHuman(f, "new-assignment");
  expect(reserve(f.claim())).toBe(true);
});

function retainLegacyFailureCounter(f: ReturnType<typeof fixture>, count: number) {
  f.config.resourceStore.db.prepare(`UPDATE app_tasks SET resource_json = json_set(
    json_remove(resource_json, '$.status.executionFailureAttemptId', '$.status.admissionFailures'),
    '$.status.executionFailures', ?) WHERE app_id = 'sample' AND task_id = 'work'`).run(count);
  f.reopen();
}

function rejectAdmission(f: ReturnType<typeof fixture>, times: number) {
  for (let index = 0; index < times; index++) {
    expect(claimObservedAppTask(f.config, {
      taskId: "work", appAgent: "owner", handler: "agent", isAgentRunnable: () => false,
    })).toMatchObject({ kind: "attention", summary: "Resolved agent owner is not a runnable agent" });
    setSystemTime(f.config.resourceStore.readTask("work")!.status.executionRetryAt!);
  }
}

function runWithoutExecution(f: ReturnType<typeof fixture>) {
  const root = f.config.appDir;
  return runTaskAttempt({
    taskId: "work",
    descriptor: { id: "sample", appDir: root, projectDir: root, agent: "owner", reconciliationPaused: false,
      resourceStore: f.config.resourceStore,
      app: defineApp({ id: "sample", version: 1, agent: "owner", inputSchema: Type.Object({}),
        tasks: { maxConsecutiveFailures: f.config.maxConsecutiveFailures } }) },
    opts: { projectsRoot: root, projectRoot: root, persistDir: root, bus: new EventBus(), hostCapacity: new HostCapacity(1) },
    dispatch: { enqueuedAt: Date.now(), startedAt: Date.now(), readyWaitMs: 0, lane: "normal" },
    reportTiming: () => { throw new Error("Recovery must not start another attempt"); },
  });
}

it("binds a single durable retry to the active direct App owner and returns the target to the controller", async () => {
  const f = fixture(1);
  failAppTaskAttempt(f.config, f.claim(), "Origin unavailable");
  const store = f.config.resourceStore;
  const root = f.config.appDir;
  const target = () => ({
    taskId: "work", expectedGeneration: 1, expectedResourceVersion: store.readTask("work")!.metadata.resourceVersion,
  });
  const first = target();
  let retry: TaskAgentInput["retryTask"];
  const run = async (taskId: string, agent: string, ownerRetry: boolean, act?: (fn: NonNullable<TaskAgentInput["retryTask"]>) => void) => {
    observeAppTaskIntent(f.config, { appAgent: "owner", intent: { ...f.intent, id: taskId, agent } });
    retry = undefined;
    return runTaskAttempt({
      taskId,
      descriptor: { id: "sample", appDir: root, projectDir: root, agent: "owner", reconciliationPaused: false,
        resourceStore: store, app: defineApp({ id: "sample", version: 1, agent: "owner", inputSchema: Type.Object({}),
          tasks: { ownerRetry, maxConsecutiveFailures: 1 } }) },
      opts: { projectsRoot: root, projectRoot: root, persistDir: root, bus: new EventBus(), hostCapacity: new HostCapacity(1),
        agents: { available: () => true, prepare: async () => true, role: (agent) => ({ agent, instructions: "" }),
          snapshot() { return this; },
          execute: async (input) => {
            retry = input.retryTask;
            if (act) act(retry!);
            return { handlerResult: { state: "converged", summary: "Checked", facts: [], actions: [] }, runId: taskId };
          } } },
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" },
      reportTiming() {},
    });
  };
  for (const [id, agent, enabled] of [["off", "owner", false], ["helper", "helper", true], ["foreign", "global/owner", true]] as const) {
    await run(id, agent, enabled);
    expect(store.readTask(id)?.status.phase).toBe("converged");
    expect(retry).toBeUndefined();
  }
  const queued = await run("rescue", "owner", true, (fn) => {
    expect(() => fn({ ...first, taskId: "rescue" })).toThrow("own");
    expect(() => fn({ ...first, expectedResourceVersion: first.expectedResourceVersion + 1 })).toThrow("version changed");
    store.setProjectLifecycle("paused");
    expect(() => fn(first)).toThrow("paused");
    store.setProjectLifecycle("active");
    const receipt = fn(first);
    expect(receipt.disposition).toBe("requeued");
    expect(fn(first)).toEqual(receipt);
  });
  expect(store.readTask("rescue")?.status.phase).toBe("converged");
  expect(queued).toContain("work");
  expect(store.readTask("work")?.status.phase).toBe("pending");
  expect(() => retry!(first)).toThrow("no longer current");
  const next = f.claim();
  expect(next.events.length).toBeGreaterThan(0);
  failAppTaskAttempt(f.config, next, "Origin still unavailable");
  await run("another", "owner", true, fn => {
    expect(() => fn(target())).toThrow("already used");
  });
  expect(store.readTask("another")?.status.phase).toBe("converged");
  expect(store.readTask("work")?.status.phase).toBe("attention");
});

it("a configured deputy can approve one block per exact model stop, never its own App", async () => {
  const f = fixture(1);
  const store = f.config.resourceStore;
  const root = f.config.appDir;
  const deputy = AppTaskResourceStore.fromDb(store.db, "deputy");
  const source = appTaskTestContext({ appId: "deputy", appDir: root, resourceStore: deputy, agent: "lead",
    tree: { root_task_id: "root", groups: { root: { id: "root", parent_id: null } } } });
  const bus = new EventBus();
  const wakes: string[] = [];
  bus.subscribe(event => {
    if (event.type === "app.task.ready") wakes.push(`${event.data.appId}/${event.data.taskId}`);
  });
  const target = defineApp({ id: "sample", version: 1, agent: "owner", inputSchema: Type.Object({}), tasks: {} });
  const stop = (reason: string) => {
    const claim = f.claim();
    if (reason === "ModelCallLimitExceeded") store.db.exec("UPDATE app_tasks SET model_calls=1200 WHERE app_id='sample'");
    failAppTaskAttempt(f.config, claim, "Stopped", { reason });
    return { appId: "sample", taskId: "work", expectedGeneration: 1,
      expectedResourceVersion: store.readTask("work")!.metadata.resourceVersion,
      stoppedAttemptId: claim.attemptId, reason: "Confirmed safe work remains" };
  };
  const run = async (taskId: string, supervisor: string | undefined, agent: string,
    review?: (approve: NonNullable<TaskAgentInput["approveModelCalls"]>) => void) => {
    observeAppTaskIntent(source, { appAgent: "lead", intent: { ...f.intent, id: taskId, agent } });
    await runTaskAttempt({
      taskId,
      descriptor: { id: "deputy", agent: "lead", appDir: root, projectDir: root, resourceStore: deputy,
        reconciliationPaused: false, app: defineApp({ id: "deputy", version: 1, agent: "lead", inputSchema: Type.Object({}) }) },
      opts: { projectsRoot: root, projectRoot: root, bus, hostCapacity: new HostCapacity(1), modelCallSupervisor: supervisor,
        appRegistrySnapshot: { id: "test", generation: 1, entries: [{ appDir: root, definition: target }] },
        agents: { available: () => true, prepare: async () => true, role: name => ({ agent: name, instructions: "" }),
          snapshot() { return this; },
          async execute(input) {
            if (review) review(input.approveModelCalls!);
            else expect(input.approveModelCalls).toBeUndefined();
            return { handlerResult: { state: "converged", summary: "Reviewed", facts: [], actions: [] }, runId: taskId };
          } } },
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" }, reportTiming() {},
    });
    expect(deputy.readTask(taskId)?.status.phase).toBe("converged");
  };
  await run("disabled", undefined, "lead");
  await run("helper", "deputy/lead", "helper");
  const ordinary = stop("HandlerExecutionFailed");
  await run("ordinary", "deputy/lead", "lead", approve => {
    expect(() => approve(ordinary)).toThrow("exact current model-limit stop");
  });
  retryFailedAppTask(f.config, ordinary);
  const first = stop("ModelCallLimitExceeded");
  let stale: TaskAgentInput["approveModelCalls"];
  await run("first", "deputy/lead", "lead", approve => {
    stale = approve;
    expect(() => approve({ ...first, appId: "deputy" })).toThrow("own App");
    expect(() => approve({ ...first, stoppedAttemptId: "wrong" })).toThrow("exact current");
    expect(() => approve({ ...first, expectedResourceVersion: 1 })).toThrow("version changed");
    store.setProjectLifecycle("paused");
    expect(() => approve(first)).toThrow("active Apps");
    store.setProjectLifecycle("active");
    const receipt = approve(first);
    expect(receipt.modelApproval).toMatchObject({ agent: "deputy/lead", actor: { taskId: "first" }, reason: first.reason });
    expect(approve(first)).toEqual(receipt);
  });
  expect(() => stale!(first)).toThrow("no longer current");
  expect(store.db.prepare("SELECT model_calls FROM app_tasks WHERE app_id='sample' AND task_id='work'").get())
    .toEqual({ model_calls: 0 });
  const second = stop("ModelCallLimitExceeded");
  await run("second", "deputy/lead", "lead", approve => {
    expect(approve(first).previousAttemptId).toBe(first.stoppedAttemptId);
    expect(store.readTask("work")?.status.phase).toBe("attention");
    expect(approve(second).previousAttemptId).toBe(second.stoppedAttemptId);
  });
  expect(wakes).toEqual(["sample/work", "sample/work"]);
  expect(store.readTask("work")?.status.phase).toBe("pending");
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")).toBeNull();
});

it.each([false, true])("exhausts the current caller after success and clock rollback (legacy=%s)", (legacy) => {
  setSystemTime(new Date("2026-10-15T00:00:00Z"));
  const f = fixture("unlimited");
  const old = f.claim();
  failAppTaskAttempt(f.config, old, "Old failure");
  setSystemTime(f.config.resourceStore.nextDueAt()!);
  const success = f.claim();
  completeAppTask(f.config, success, { summary: "First ask answered", result: { value: 17 } });
  setSystemTime(new Date("2026-10-14T00:00:00Z"));
  admitTaskInput(f.config, { appId: "sample", attachment: { kind: "existing", taskId: "work" },
    idempotencyKey: "ask:new", inputContext: { id: "new", source: { kind: "app", id: "second-caller" },
      input: { kind: "measure", data: { sample: "two" } } } });
  let last;
  for (let index = 0; index < 3; index++) {
    last = f.claim();
    failAppTaskAttempt(f.config, last, "Current failure");
    setSystemTime(f.config.resourceStore.nextDueAt()!);
  }
  if (legacy) retainLegacyFailureCounter(f, 3);
  else f.reopen();
  f.config.maxConsecutiveFailures = 2;
  expect(() => f.claim()).toThrow("attention");
  expect(f.config.resourceStore.readTask("work")!.status).toMatchObject({
    executionFailures: 3, executionFailureAttemptId: last!.attemptId,
    retryExhausted: { attemptId: last!.attemptId, failures: 3, limit: 2 },
  });
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:new", "failure"))
    .toMatchObject({ attemptId: last!.attemptId });
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:new", "failure")!.summary).toContain("Automatic retries exhausted");
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")?.attemptId).toBe(success.attemptId);
  expect(f.config.resourceStore.readAttempt(old.attemptId)?.retryExhausted).toBeUndefined();
});

it.each([false, true])("does not charge legacy admission checks as failed attempts (older successful episode=%s)", (oldEpisode) => {
  const f = fixture();
  if (oldEpisode) {
    failAppTaskAttempt(f.config, f.claim(), "Old failure");
    setSystemTime(f.config.resourceStore.nextDueAt()!);
    deferAppTask(f.config, f.claim(), { disposition: "waiting", continue: true, summary: "Useful progress accepted", facts: [] });
  }
  rejectAdmission(f, 3);
  retainLegacyFailureCounter(f, 3);
  const first = f.claim();
  expect(f.config.resourceStore.readTask("work")!.status.executionFailures).toBeUndefined();
  expect(failAppTaskAttempt(f.config, first, "First real failure").status).toBe("retrying");
  expect(f.config.resourceStore.readTask("work")!.status).toMatchObject({
    executionFailures: 1, executionFailureAttemptId: first.attemptId,
  });
  for (let failures = 2; failures <= 3; failures++) {
    setSystemTime(f.config.resourceStore.nextDueAt()!);
    expect(failAppTaskAttempt(f.config, f.claim(), "Still failing").status).toBe(failures === 3 ? "exhausted" : "retrying");
  }
});

it("preserves real legacy failures while subtracting admission checks", () => {
  const f = fixture("unlimited");
  for (let index = 0; index < 2; index++) {
    failAppTaskAttempt(f.config, f.claim(), "Real failure");
    setSystemTime(f.config.resourceStore.nextDueAt()!);
  }
  rejectAdmission(f, 3);
  retainLegacyFailureCounter(f, 5);
  f.config.maxConsecutiveFailures = undefined;
  const third = f.claim();
  expect(f.config.resourceStore.readTask("work")!.status.executionFailures).toBe(2);
  expect(failAppTaskAttempt(f.config, third, "Third real failure").status).toBe("exhausted");
  expect(f.config.resourceStore.readTask("work")!.status.retryExhausted?.failures).toBe(3);
});

it.each([false, true])("preserves a legacy explicit reset (later admission checks=%s)", (admissionChecks) => {
  const f = fixture("unlimited");
  for (let index = 0; index < 3; index++) {
    failAppTaskAttempt(f.config, f.claim(), "Real failure");
    setSystemTime(f.config.resourceStore.nextDueAt()!);
  }
  const task = f.config.resourceStore.readTask("work")!;
  retryFailedAppTask(f.config, { appId: "sample", taskId: "work", expectedGeneration: task.metadata.generation,
    expectedResourceVersion: task.metadata.resourceVersion, ...(admissionChecks ? { controlKey: "reviewed-reset" } : {}) });
  if (admissionChecks) rejectAdmission(f, 3);
  retainLegacyFailureCounter(f, admissionChecks ? 3 : 0);
  f.config.maxConsecutiveFailures = undefined;
  const first = f.claim();
  expect(failAppTaskAttempt(f.config, first, "First failure after reset").status).toBe("retrying");
  expect(f.config.resourceStore.readTask("work")!.status.executionFailures).toBe(1);
});

it("explicit unlimited policy continues hourly, preserving its deadline and input across reopen", () => {
  const f = fixture("unlimited");
  let now = Date.now();
  let previousDelay = 0;
  for (let failures = 1; failures <= 20; failures++) {
    setSystemTime(now);
    const claim = f.claim();
    expect(claim.events.some(({ event }) => event.type === "app.task.requested")).toBe(true);
    failAppTaskAttempt(f.config, claim, "Source still unavailable");
    const task = f.config.resourceStore.readTask("work")!;
    const due = task.status.executionRetryAt!;
    const delay = due - now;
    expect(delay).toBeGreaterThanOrEqual(previousDelay);
    expect(delay).toBeLessThanOrEqual(60 * 60_000);
    if (failures >= 8) expect(delay).toBe(60 * 60_000);
    if (failures === 15) {
      recordAppTaskTrigger(f.config, "work", { type: "sample.source.changed", eventId: 99 });
      f.reopen();
      expect(f.config.resourceStore.nextDueAt()).toBe(due);
      setSystemTime(due - 1);
      expect(claimObservedAppTask(f.config, { taskId: "work", appAgent: "owner", handler: "agent" }))
        .toMatchObject({ kind: "waiting", retryAt: due });
    }
    expect(task.status.executionFailures).toBe(failures);
    expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")).toBeNull();
    expect(f.config.resourceStore.isCancelled("work")).toBe(false);
    previousDelay = delay;
    now = due;
  }
  setSystemTime(now);
  const final = f.claim();
  expect(final.events.some(({ event }) => event.eventId === 99)).toBe(true);
  completeAppTask(f.config, final, { summary: "Source restored", result: { value: 17 } });
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")?.attemptId).toBe(final.attemptId);
  expect(f.config.resourceStore.readTask("work")?.status.executionRetryAt).toBeUndefined();
});

it("honors a larger explicit allowance and restores the default when the override is omitted", () => {
  setSystemTime(new Date("2026-09-11T00:00:00Z"));
  const f = fixture(5);
  for (let failures = 1; failures <= 3; failures++) {
    expect(failAppTaskAttempt(f.config, f.claim(), "Source unavailable").status).toBe("retrying");
    const task = f.config.resourceStore.readTask("work")!;
    expect(task.status.retryExhausted).toBeUndefined();
    expect(task.status.executionRetryAt! - Date.now()).toBe(30_000 * 2 ** (failures - 1));
    setSystemTime(task.status.executionRetryAt!);
    f.reopen();
  }
  // A default is selected by omission; reload does not erase spent attempts.
  f.config.maxConsecutiveFailures = undefined;
  expect(() => f.claim()).toThrow("attention");
  expect(f.config.resourceStore.readTask("work")!.status.retryExhausted)
    .toMatchObject({ failures: 3, limit: 3 });
});

it("uses the real due timer after restart, preserves cooldown under early wakes, and releases capacity", async () => {
  const f = fixture();
  const capacity = new HostCapacity(1);
  let failure!: () => void;
  let success!: () => void;
  let reject!: (error: unknown) => void;
  const failed = new Promise<void>((resolve) => { failure = resolve; });
  const done = new Promise<void>((resolve, no) => { success = resolve; reject = no; });
  const timeout = setTimeout(() => reject(new Error("Persisted retry did not execute")), 5_000);
  let attempts = 0;
  let retryAt = 0;
  let retryStartedAt = 0;
  let earlyWakes = 0;
  let scheduler: AppTaskRecoveryScheduler;
  const createController = () => new AppTaskController({ maxConcurrent: 1, capacity,
    onError: (_id, error) => reject(error),
    async reconcile() {
      // Simulate restart near the end of a real 30-second cooldown.
      if (attempts === 0) setSystemTime(Date.now() - 29_000);
      const claim = claimObservedAppTask(f.config, { taskId: "work", appAgent: "owner", handler: "agent" });
      if (claim.kind === "waiting") { earlyWakes++; return; }
      if (claim.kind !== "claimed") throw new Error(`Unexpected ${claim.kind}`);
      attempts++;
      if (attempts === 1) {
        expect(failAppTaskAttempt(f.config, claim, "Provider unavailable").status).toBe("retrying");
        retryAt = f.config.resourceStore.readTask("work")!.status.executionRetryAt!;
        // Restore the real clock so the scheduler waits for the remaining second.
        setSystemTime();
        scheduler.stateChanged();
        failure();
        return;
      }
      retryStartedAt = Date.now();
      expect(claim.events.some(({ event }) => event.type === "app.task.requested")).toBe(true);
      completeAppTask(f.config, claim, { summary: "Measured", result: { value: 17 } });
      scheduler.stateChanged();
      success();
    },
  });
  let controller = createController();
  const createScheduler = () => new AppTaskRecoveryScheduler({ source: f.config.resourceStore,
    enqueue: (id, options) => { controller.enqueue(id, options); } });
  scheduler = createScheduler();
  try {
    scheduler.start();
    await Promise.race([failed, done]);
    // This cannot acquire until the controller releases its failed attempt.
    const release = await Promise.race([capacity.acquire(), done.then(() => { throw new Error("Retry held capacity through its delay"); })]);
    expect(Date.now()).toBeLessThan(retryAt);
    release();
    scheduler.close();
    controller.close();
    await controller.whenDrained();
    f.reopen();
    expect(f.config.resourceStore.nextDueAt()).toBe(retryAt);
    controller = createController();
    scheduler = createScheduler();
    recordAppTaskTrigger(f.config, "work", { type: "project.task.tick", eventId: 99 });
    expect(f.config.resourceStore.listRecoveryCandidates().items).toEqual([]);
    controller.enqueue("work");
    scheduler.start();
    await done;
    expect(earlyWakes).toBeGreaterThan(0);
    expect(attempts).toBe(2);
    expect(retryStartedAt).toBeGreaterThanOrEqual(retryAt);
    expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")?.result).toEqual({ value: 17 });
    expect(f.config.resourceStore.nextDueAt()).toBeNull();
    expect(f.config.resourceStore.listRecoveryCandidates().items).toEqual([]);
    expect(f.config.resourceStore.readCancellation("work")).toBeNull();
  } finally {
    clearTimeout(timeout);
    scheduler.close();
    controller.close();
    await controller.whenDrained();
  }
});

it("fences a due retry when another connection pauses the project immediately before claiming", () => {
  const f = fixture();
  failAppTaskAttempt(f.config, f.claim(), "Provider unavailable");
  setSystemTime(new Date(f.config.resourceStore.nextDueAt()!));
  const store = f.config.resourceStore;
  const other = AppTaskResourceStore.openStandalone(f.databasePath, "sample");
  const before = store.readTaskContext({ taskIds: ["work"] });
  const commit = store.commit.bind(store);
  const interleave = spyOn(store, "commit").mockImplementationOnce((mutation) => {
    other.setProjectLifecycle("paused");
    return commit(mutation);
  });
  try {
    expect(claimObservedAppTask(f.config, { taskId: "work", appAgent: "owner", handler: "agent" }).kind).toBe("waiting");
    expect(interleave).toHaveBeenCalledTimes(1);
    expect(store.readTaskContext({ taskIds: ["work"] }).resources).toEqual(before.resources);
    expect(store.readTaskContext({ taskIds: ["work"] }).attempts).toEqual(before.attempts);
    interleave.mockRestore();
    expect(claimObservedAppTask(f.config, { taskId: "work", appAgent: "owner", handler: "agent" }).kind).toBe("waiting");
    other.setProjectLifecycle("active");
    expect(f.claim().generation).toBe(before.resources!.work!.metadata.generation);
  } finally {
    interleave.mockRestore();
    other.close();
  }
});

it("retains ordered failure input and newer human steering through a paced retry", () => {
  const f = fixture();
  const first = f.claim();
  const steering = { type: "message.created", source: "human", eventId: 81,
    data: { text: "Use the corrected sample location" } };
  recordAppTaskTrigger(f.config, "work", steering);
  failAppTaskAttempt(f.config, first, "Provider unavailable");
  f.reopen();
  expect(() => f.claim()).toThrow("waiting");
  setSystemTime(new Date(f.config.resourceStore.nextDueAt()!));
  const next = f.claim();
  expect(next.events.map(({ event }) => event)).toEqual([...first.events.map(({ event }) => event), steering]);
  expect(next.generation).toBe(first.generation);
  expect(f.config.resourceStore.readAttempt(first.attemptId)?.state).toBe("failed");
});

function admitHuman(f: ReturnType<typeof fixture>, id = "correction") {
  return admitTaskInput(f.config, {
    appId: "sample",
    attachment: { kind: "existing", taskId: "work" },
    idempotencyKey: `human:${id}`,
    inputContext: {
      id,
      source: { kind: "human", id },
      input: { kind: "message", data: { text: "Use the corrected source" } },
    },
  });
}

it("a new human admission waives one cooldown across reopen without resetting failure cost", () => {
  setSystemTime(new Date("2026-09-11T00:00:00Z"));
  const f = fixture();
  const first = f.claim();
  failAppTaskAttempt(f.config, first, "Source unavailable");
  expect(f.config.resourceStore.nextDueAt()).toBe(Date.now() + 30_000);
  admitHuman(f);
  f.reopen();
  expect(f.config.resourceStore.readTask("work")?.status.executionFailures).toBe(1);
  expect(f.config.resourceStore.listRecoveryCandidates().items.map(({ taskId }) => taskId)).toContain("work");
  const next = f.claim();
  expect(next.events.map(({ event }) => event.idempotencyKey)).toEqual(["ask:measure", "human:correction"]);
  expect(next.previousAttempt?.attemptId).toBe(first.attemptId);
  failAppTaskAttempt(f.config, next, "Still unavailable");
  const due = Date.now() + 60_000;
  expect(f.config.resourceStore.nextDueAt()).toBe(due);
  expect(f.config.resourceStore.readTask("work")?.status.executionFailures).toBe(2);
  admitHuman(f); // Durable replay must not buy another early attempt.
  recordAppTaskTrigger(f.config, "work", { type: "project.task.tick", eventId: 100 });
  admitTaskInput(f.config, {
    appId: "sample",
    attachment: { kind: "existing", taskId: "work" },
    idempotencyKey: "system:review",
    inputContext: {
      id: "review",
      source: { kind: "system", id: "timer" },
      humanRequested: true,
      input: { kind: "review", data: {} },
    },
  });
  f.reopen();
  expect(f.config.resourceStore.nextDueAt()).toBe(due);
  expect(() => f.claim()).toThrow("waiting");
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")).toBeNull();
  expect(readAppTaskAdmissionOutcome(f.config, "work", "human:correction")).toBeNull();
});

it.each(["executor failure", "rejected result"])("human input arriving during %s gets one fresh attempt", (kind) => {
  setSystemTime(new Date("2026-09-11T00:00:00Z"));
  const f = fixture();
  const first = f.claim();
  admitHuman(f);
  const retry =
    kind === "executor failure"
      ? failAppTaskAttempt(f.config, first, "Source unavailable")
      : failAppTaskAttempt(f.config, first, "Invalid result", { facts: [], reason: "InvalidHandlerResult" });
  expect(retry.retryAt).toBeNull();
  f.reopen();
  const report = readAppTaskAdmissionOutcome(f.config, "work", "ask:measure", "report");
  expect(report).toMatchObject({ attemptId: first.attemptId, state: "error", reportRevision: 1 });
  // Input admitted during execution was not considered by the failing attempt.
  expect(readAppTaskAdmissionOutcome(f.config, "work", "human:correction", "report")).toBeNull();
  expect(f.config.resourceStore.readAttempt(first.attemptId)?.acceptedResult).toBeUndefined();
  const next = f.claim();
  expect(next.events.map(({ event }) => event.idempotencyKey)).toEqual(["ask:measure", "human:correction"]);
  expect(next.previousAttempt?.attemptId).toBe(first.attemptId);
  expect(f.config.resourceStore.readTask("work")?.status.executionFailures).toBe(1);
  admitHuman(f); // Replay while running is not a new human message either.
  expect(failAppTaskAttempt(f.config, next, "Still unavailable").retryAt).toBe(Date.now() + 60_000);
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure", "report")).toEqual(report);
  expect(readAppTaskAdmissionOutcome(f.config, "work", "human:correction", "report"))
    .toMatchObject({ attemptId: next.attemptId, state: "error", reportRevision: 1 });
  expect(f.config.resourceStore.nextDueAt()).toBe(Date.now() + 60_000);
  expect(() => f.claim()).toThrow("waiting");
});

it("reports rejected workflow output and retries the declared procedure with backoff", () => {
  const f = fixture();
  observeAppTaskIntent(f.config, { appAgent: "owner", intent: { ...f.intent, workflow: "measure" } });
  const workflow = f.claim("auto");
  failAppTaskAttempt(f.config, workflow, "Handler result was rejected: obsolete execution decision", {
    reason: "HandlerResultInvalid", facts: ["workflow:observation"],
  });
  f.reopen();
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure", "report"))
    .toMatchObject({ attemptId: workflow.attemptId, state: "error", reportRevision: 1 });
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")).toBeNull();
  expect(() => f.claim("auto")).toThrow("waiting");
  setSystemTime(f.config.resourceStore.readTask("work")!.status.executionRetryAt!);
  const retry = f.claim("auto");
  expect(retry.handler).toBe("workflow:measure");
  expect(retry.events).toEqual(workflow.events);
  completeAppTask(f.config, retry, { summary: "Verified measurement", result: { value: 17 } });
  f.reopen();
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure"))
    .toMatchObject({ attemptId: retry.attemptId, result: { value: 17 } });
});

it.each(["workflow", "executor"] as const)("retries the declared %s across failure, restart, partial progress and new input", (kind) => {
  setSystemTime(new Date("2026-10-04T00:00:00Z"));
  const f = fixture();
  const intent = { ...f.intent, [kind]: "measure" };
  observeAppTaskIntent(f.config, { appAgent: "owner", intent });
  const original = f.claim("auto");
  expect(original.handler).toBe(`${kind}:measure`);
  failAppTaskAttempt(f.config, original, "Unexpected procedure failure", { facts: ["receipt:original-effect"] });
  const failed = f.config.resourceStore.readAttempt(original.attemptId);
  const due = f.config.resourceStore.readTask("work")!.status.executionRetryAt!;
  f.reopen();
  expect(claimObservedAppTask(f.config, { taskId: "work", appAgent: "owner", handler: "auto" }))
    .toMatchObject({ kind: "waiting", retryAt: due });
  setSystemTime(due + 1);
  const retry = f.claim("auto");
  expect(retry.handler).toBe(`${kind}:measure`);
  expect(retry.previousAttempt?.failureReason).toBe("HandlerExecutionFailed");
  expect(retry.previousAttempt?.attemptId).toBe(original.attemptId);
  f.reopen(); // Retry identity and prior failure survive reopening before settlement.
  expect(f.config.resourceStore.readAttempt(retry.attemptId)?.failoverFromAttemptId).toBeUndefined();
  reportAppTaskFailure(f.config, retry, { state: "incomplete", summary: "Diagnosis retained; original work remains", facts: ["diagnosis:partial"] });
  setSystemTime(f.config.resourceStore.readTask("work")!.status.executionRetryAt! + 1);
  f.reopen();
  const continuation = f.claim("auto");
  expect(continuation.handler).toBe(`${kind}:measure`);
  expect(f.config.resourceStore.readAttempt(continuation.attemptId)?.failoverFromAttemptId).toBeUndefined();
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")).toBeNull();
  completeAppTask(f.config, continuation, { summary: "Recovered and verified", facts: ["defect:retained-for-evaluation"] });
  expect(f.config.resourceStore.readAttempt(original.attemptId)).toEqual(failed);
  expect(f.config.resourceStore.readAttempt(retry.attemptId)?.failoverFromAttemptId).toBeUndefined();
  observeAppTaskIntent(f.config, { appAgent: "owner", intent: { ...intent, outcome: "Read the revised measurement" } });
  expect(f.claim("auto").handler).toBe(`${kind}:measure`);
});

it.each(["incomplete", "waiting", "converged"] as const)("ignores historical agent selection after %s without losing accepted evidence", (state) => {
  const f = fixture();
  observeAppTaskIntent(f.config, { appAgent: "owner", intent: { ...f.intent, workflow: "measure" } });
  // Simulate a persisted fallback attempt from an older Host, without revising
  // the Task or erasing the accepted result and outstanding work.
  const oldAgent = f.claim("agent");
  const progress = { summary: "Diagnosis retained", facts: ["diagnosis:partial"] };
  if (state === "incomplete") reportAppTaskFailure(f.config, oldAgent, progress);
  else if (state === "converged") completeAppTask(f.config, oldAgent, progress);
  else deferAppTask(f.config, oldAgent, { ...progress, disposition: "waiting",
    conditions: [{ id: "approval", type: "approval.observed", subject: "candidate:one", expected: true, owner: "human:reviewer" }] });
  const conditionIds = f.config.resourceStore.readTask("work")!.status.conditionIds;
  f.reopen();
  if (state === "incomplete") setSystemTime(f.config.resourceStore.readTask("work")!.status.executionRetryAt!);
  else recordAppTaskTrigger(f.config, "work", { type: "sample.updated", eventId: 99 });
  const retry = f.claim("auto");
  expect(retry.handler).toBe("workflow:measure");
  expect(retry.previousAttempt?.acceptedResult?.summary).toBe("Diagnosis retained");
  expect(retry.generation).toBe(oldAgent.generation);
  expect(f.config.resourceStore.readTask("work")!.status.conditionIds).toEqual(conditionIds);
  if (state === "converged") expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")?.attemptId).toBe(oldAgent.attemptId);
  else expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")).toBeNull();
});

it("does not invent a failover from a historical CLI failure or a failed claim", () => {
  const f = fixture();
  const original = f.claim("cli:measure");
  failAppTaskAttempt(f.config, original, "CLI failed before returning a result");
  setSystemTime(f.config.resourceStore.readTask("work")!.status.executionRetryAt!);
  const commit = spyOn(f.config.resourceStore, "commit").mockImplementationOnce(() => {
    throw new Error("Claim storage unavailable");
  });
  try {
    expect(() => f.claim("auto")).toThrow("Claim storage unavailable");
  } finally {
    commit.mockRestore();
  }
  f.reopen();
  const count = () => f.config.resourceStore.db.prepare(`SELECT COUNT(*) AS n FROM app_task_attempts
    WHERE json_extract(attempt_json, '$.failoverFromAttemptId') IS NOT NULL`).get();
  expect(count()).toEqual({ n: 0 });
  const retry = f.claim("auto");
  f.reopen();
  expect(f.config.resourceStore.readAttempt(retry.attemptId)?.failoverFromAttemptId).toBeUndefined();
  expect(count()).toEqual({ n: 0 });
});

it("does not resume owner-stopped procedure work until new input", () => {
  const f = fixture();
  observeAppTaskIntent(f.config, { appAgent: "owner", intent: { ...f.intent, executor: "measure" } });
  failAppTaskAttempt(f.config, f.claim("auto"), "Procedure failed");
  setSystemTime(f.config.resourceStore.readTask("work")!.status.executionRetryAt!);
  const retry = f.claim("auto");
  expect(retry.handler).toBe("executor:measure");
  stopAppTaskAttempt(f.config, {
    taskId: "work", attemptId: retry.attemptId, expectedGeneration: retry.generation, reason: "Stop this work",
  });
  f.reopen();
  expect(listRunnableAppTaskIds(f.config)).not.toContain("work");
  expect(claimObservedAppTask(f.config, { taskId: "work", appAgent: "owner", handler: "auto" }))
    .toMatchObject({ kind: "attention" });
  admitHuman(f);
  expect(f.claim("auto").handler).toBe("executor:measure");
});

it("failed capability admission consumes the human opportunity without an unpaced retry loop", () => {
  setSystemTime(new Date("2026-09-11T00:00:00Z"));
  const f = fixture();
  failAppTaskAttempt(f.config, f.claim(), "Source unavailable");
  admitHuman(f);
  const claim = claimObservedAppTask(f.config, {
    taskId: "work",
    appAgent: "owner",
    handler: "agent",
    isAgentRunnable: () => false,
  });
  expect(claim.kind).toBe("attention");
  expect(f.config.resourceStore.nextDueAt()).toBe(Date.now() + 250);
  admitHuman(f);
  expect(() => f.claim()).toThrow("waiting");
  setSystemTime(new Date(f.config.resourceStore.nextDueAt()!));
  failAppTaskAttempt(f.config, f.claim(), "Source still unavailable");
  expect(f.config.resourceStore.nextDueAt()).toBe(Date.now() + 60_000);
});

it("a rejected human admission cannot clear durable cooldown", () => {
  setSystemTime(new Date("2026-09-11T00:00:00Z"));
  const f = fixture();
  failAppTaskAttempt(f.config, f.claim(), "Source unavailable");
  const before = f.config.resourceStore.readTask("work");
  const commit = spyOn(f.config.resourceStore, "commit").mockImplementationOnce(() => {
    throw new Error("Admission storage unavailable");
  });
  try {
    expect(() => admitHuman(f)).toThrow("Admission storage unavailable");
  } finally {
    commit.mockRestore();
  }
  f.reopen();
  expect(f.config.resourceStore.readTask("work")).toEqual(before);
  expect(() => f.claim()).toThrow("waiting");
  admitHuman(f);
  expect(f.claim().events.map(({ event }) => event.idempotencyKey)).toEqual(["ask:measure", "human:correction"]);
});

it.each(["execution error", "failure report"])("allows an explicit owner retry during cooldown after %s", (kind) => {
  const f = fixture();
  const first = f.claim();
  if (kind === "execution error") failAppTaskAttempt(f.config, first, "Provider unavailable");
  else reportAppTaskFailure(f.config, first, { summary: "Source unavailable", facts: ["source:offline"] });
  const facts = f.config.resourceStore.readAttempt(first.attemptId);
  const resource = f.config.resourceStore.readTask("work")!;
  const instruction = { appId: "sample", taskId: "work", controlKey: "owner-retry",
    expectedGeneration: resource.metadata.generation, expectedResourceVersion: resource.metadata.resourceVersion };
  const receipt = retryFailedAppTask(f.config, instruction);
  expect(retryFailedAppTask(f.config, instruction)).toEqual(receipt);
  expect(f.config.resourceStore.nextDueAt()).toBeNull();
  expect(f.config.resourceStore.readAttempt(first.attemptId)).toEqual(facts);
  const next = f.claim();
  expect(next.events).toEqual(kind === "execution error" ? first.events : []);
  expect(next.continuedInputKeys).toEqual(["ask:measure"]);
  expect(next.generation).toBe(first.generation);
  expect(f.config.resourceStore.readTask("work")?.status.executionFailures).toBeUndefined();
});

it("lets a later repair input pass a considered backlog before the original input resumes", () => {
  const f = fixture();
  for (let index = 1; index <= 34; index++) {
    recordAppTaskTrigger(f.config, "work", { type: "sample.observed", eventId: index, data: { index } });
  }
  admitTaskInput(f.config, {
    appId: "sample",
    attachment: { kind: "existing", taskId: "work" },
    idempotencyKey: "ask:repair",
    inputContext: {
      id: "repair",
      source: { kind: "app", id: "caller" },
      input: { kind: "message", data: { text: "repair" } },
    },
  });

  const first = f.claim();
  expect(first.events).toHaveLength(32);
  expect(first.events.some(({ event }) => event.idempotencyKey === "ask:repair")).toBe(false);
  reportAppTaskFailure(f.config, first, {
    summary: "The original prerequisite is unavailable",
    facts: ["probe:failed"],
    inputKeys: ["ask:measure"],
  });
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")).toBeNull();
  expect(f.config.resourceStore.readTask("work")?.status.inputWaits?.["ask:measure"]?.pending).toBe(true);

  const failed = f.config.resourceStore.readTask("work")!;
  retryFailedAppTask(f.config, {
    appId: "sample",
    taskId: "work",
    expectedGeneration: failed.metadata.generation,
    expectedResourceVersion: failed.metadata.resourceVersion,
    controlKey: "owner-retry-backlog",
  });
  const repair = f.claim();
  expect(repair.events.some(({ event }) => event.idempotencyKey === "ask:repair")).toBe(true);
  expect(repair.events.some(({ event }) => event.idempotencyKey === "ask:measure")).toBe(false);
  expect(repair.continuedInputKeys).toContain("ask:measure");
  completeAppTask(f.config, repair, { summary: "Repair request answered", inputKeys: ["ask:repair"] });
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:repair")?.attemptId).toBe(repair.attemptId);
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")).toBeNull();

  const original = f.claim();
  expect(original.continuedInputKeys).toContain("ask:measure");
  completeAppTask(f.config, original, { summary: "Original request answered", inputKeys: ["ask:measure"] });
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")?.attemptId).toBe(original.attemptId);
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:repair")?.attemptId).toBe(repair.attemptId);
});

it.each(["omitted", "explicit", "execution"])(
  "keeps diagnostic facts scoped when the next failure is %s",
  (kind) => {
    setSystemTime(Date.now());
    const f = fixture();
    const first = f.claim();
    reportAppTaskFailure(f.config, first, { summary: "Source unavailable", facts: ["source:offline"] });
    const accepted = f.config.resourceStore.readAttempt(first.attemptId);
    setSystemTime(f.config.resourceStore.readTask("work")!.status.executionRetryAt!);
    const next = f.claim();
    if (kind === "execution") failAppTaskAttempt(f.config, next, "Executor disconnected");
    else
      failAppTaskAttempt(f.config, next, "Later result was rejected", {
        facts: [],
        reason: "HandlerResultInvalid",
        ...(kind === "explicit" ? { facts: ["result:invalid"] } : {}),
      });
    f.reopen();
    expect(f.config.resourceStore.readTask("work")?.status).toMatchObject({
      phase: "pending",
      executionFailures: 2,
      facts: kind === "execution" ? ["source:offline"] : kind === "explicit" ? ["result:invalid"] : [],
    });
    expect(f.config.resourceStore.readAttempt(first.attemptId)).toEqual(accepted);
    expect(f.config.resourceStore.readAttempt(next.attemptId)?.acceptedResult).toBeUndefined();
    expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")).toBeNull();
    expect(f.config.resourceStore.isCancelled("work")).toBe(false);
    setSystemTime(f.config.resourceStore.readTask("work")!.status.executionRetryAt!);
    const retry = f.claim();
    expect(retry.continuedInputKeys).toEqual(["ask:measure"]);
    expect(retry.events.map(({ event }) => event.idempotencyKey)).toEqual([undefined]);
  },
);

it("accepts failure facts without resolving the ask, then succeeds on the same assignment", () => {
  const f = fixture();
  const first = f.claim();
  reportAppTaskFailure(f.config, first, { summary: "Could not read this measurement", result: { problem: "source offline" }, facts: ["source:offline"] });
  f.reopen();
  expect(f.config.resourceStore.readAttempt(first.attemptId)).toMatchObject({ state: "completed",
    acceptedResult: { state: "incomplete", facts: ["source:offline"] } });
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")).toBeNull();
  const due = f.config.resourceStore.readTask("work")!.status.executionRetryAt!;
  expect(() => f.claim()).toThrow("waiting");
  setSystemTime(new Date(due));
  const next = f.claim();
  expect(next.taskId).toBe(first.taskId);
  expect(next.generation).toBe(first.generation);
  expect(next.events).toEqual([]);
  expect(next.continuedInputKeys).toEqual(["ask:measure"]);
  expect(next.previousAttempt).toMatchObject({
    attemptId: first.attemptId,
    generation: first.generation,
    state: "completed",
    acceptedResult: {
      state: "incomplete",
      summary: "Could not read this measurement",
      result: { problem: "source offline" },
      facts: ["source:offline"],
    },
  });
  next.previousAttempt!.acceptedResult!.facts.push("untrusted consumer edit");
  expect(f.config.resourceStore.readAttempt(first.attemptId)?.acceptedResult?.facts).toEqual(["source:offline"]);
  expect(f.config.resourceStore.readTask("work")?.status.facts).toEqual(["source:offline"]);
  completeAppTask(f.config, next, { summary: "Source repaired; measurement read", result: { value: 17 } });
  f.reopen();
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")).toMatchObject({ attemptId: next.attemptId, result: { value: 17 } });
  expect(f.config.resourceStore.readAttempt(first.attemptId)?.acceptedResult?.state).toBe("incomplete");
  expect(f.config.resourceStore.nextDueAt()).toBeNull();
});

it("rolls failure, input restoration and deadline back together, and guards indexed hint updates", () => {
  setSystemTime(new Date("2026-09-11T00:00:00Z"));
  const f = fixture();
  const claim = f.claim();
  f.config.resourceStore.db.exec(`CREATE TRIGGER reject_retry BEFORE UPDATE ON app_tasks
    BEGIN SELECT RAISE(ABORT, 'retry write rejected'); END`);
  expect(() => failAppTaskAttempt(f.config, claim, "Provider unavailable")).toThrow("retry write rejected");
  expect(f.config.resourceStore.readAttempt(claim.attemptId)?.state).toBe("running");
  expect(f.config.resourceStore.readTask("work")?.status.executionRetryAt).toBeUndefined();
  f.config.resourceStore.db.exec("DROP TRIGGER reject_retry");
  failAppTaskAttempt(f.config, claim, "Provider unavailable");
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure", "report"))
    .toMatchObject({ attemptId: claim.attemptId, state: "error", reportRevision: 1 });
  const due = f.config.resourceStore.nextDueAt();
  expect(due).toBe(Date.now() + 30_000);
  f.config.resourceStore.setRecoveryState("work", { ready: true, changed: true, nextCheckAt: null });
  expect(f.config.resourceStore.nextDueAt()).toBe(due);
  expect(f.config.resourceStore.listRecoveryCandidates().items).toEqual([]);
  expect(f.config.resourceStore.readTask("work")?.status.executionFailures).toBe(1);
});

it("applies owner revision during cooldown and fences retry plus late failure on closure", () => {
  const f = fixture();
  const first = f.claim();
  failAppTaskAttempt(f.config, first, "Provider unavailable");
  const oldDue = f.config.resourceStore.nextDueAt()!;
  observeAppTaskIntent(f.config, { intent: { ...f.intent, outcome: "Read the cheaper replacement measurement" }, appAgent: "owner" });
  expect(f.config.resourceStore.readTask("work")?.status.executionRetryAt).toBe(oldDue);
  setSystemTime(oldDue + 1);
  const revised = f.claim();
  expect(revised.generation).toBeGreaterThan(first.generation);
  expect(revised.previousAttempt).toMatchObject({
    attemptId: first.attemptId,
    generation: first.generation,
    state: "failed",
    summary: "Provider unavailable",
  });
  expect(revised.intent.outcome).toBe("Read the cheaper replacement measurement");
  const resource = f.config.resourceStore.readTask("work")!;
  cancelAppTask(f.config, { appId: "sample", taskId: "work", decision: "app-policy", reason: "Owner withdrew this assignment",
    expectedGeneration: resource.metadata.generation, expectedResourceVersion: resource.metadata.resourceVersion });
  const admissions = f.config.resourceStore.readTaskContext({ taskIds: [], admissionIds: ["ask:measure"] }).appTaskAdmissions;
  expect(failAppTaskAttempt(f.config, revised, "Late provider failure").status).toBe("superseded");
  f.reopen();
  expect(f.config.resourceStore.readTaskContext({ taskIds: [], admissionIds: ["ask:measure"] }).appTaskAdmissions).toEqual(admissions);
  setSystemTime(new Date(oldDue + 1));
  expect(recordAppTaskTrigger(f.config, "work", { type: "project.task.tick" }).kind).not.toBe("recorded");
  expect(claimObservedAppTask(f.config, { taskId: "work", appAgent: "owner", handler: "agent" }).kind).toBe("completed");
  expect(f.config.resourceStore.listRecoveryCandidates().items).toEqual([]);
});

it.each(["error", "incomplete"] as const)("bounds %s attempts by default and returns exhaustion without answering the input", (kind) => {
  setSystemTime(new Date("2026-09-11T00:00:00Z"));
  const f = fixture();
  const progress = f.claim();
  deferAppTask(f.config, progress, { disposition: "waiting", continue: true, report: true,
    summary: "Saved one measurement", facts: ["sample:one"] });
  let last;
  for (let failures = 1; failures <= 3; failures++) {
    last = f.claim();
    if (kind === "error") {
      expect(failAppTaskAttempt(f.config, last, "Source unavailable").status)
        .toBe(failures === 3 ? "exhausted" : "retrying");
    } else reportAppTaskFailure(f.config, last, { summary: "Measurement partial; source unavailable", facts: ["sample:one"] });
    const state = f.config.resourceStore.readTask("work")!.status;
    expect(state.executionFailures).toBe(failures);
    expect(state.phase).toBe(failures === 3 ? "attention" : "pending");
    if (failures < 3) {
      expect(state.executionRetryAt! - Date.now()).toBe(failures === 1 ? 30_000 : 60_000);
      setSystemTime(state.executionRetryAt!);
    }
    f.reopen();
  }
  const exhausted = f.config.resourceStore.readAttempt(last!.attemptId)!;
  expect(exhausted.retryExhausted).toMatchObject({ attemptId: last!.attemptId, failures: 3, limit: 3 });
  expect(readRuntimeTaskView({ taskStateConfig: f.config }, "work"))
    .toMatchObject({ status: "attention", retryExhausted: exhausted.retryExhausted });
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure", "progress"))
    .toMatchObject({ attemptId: progress.attemptId, reportRevision: 1 });
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure", "failure"))
    .toMatchObject({ attemptId: last!.attemptId, reportRevision: 3, summary: expect.stringContaining("Automatic retries exhausted") });
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")).toBeNull();
  expect(failAppTaskAttempt(f.config, last!, "Duplicate failure").status).toBe("superseded");
  // Even selecting unlimited policy, saving requirements and forcing ready hints cannot renew exhaustion.
  f.config.maxConsecutiveFailures = "unlimited";
  observeAppTaskIntent(f.config, { appAgent: "owner", intent: { ...f.intent, outcome: "Use the replacement source" } });
  recordAppTaskTrigger(f.config, "work", { type: "source.changed", eventId: 99 });
  f.config.resourceStore.setRecoveryState("work", { ready: true, changed: true });
  expect(f.config.resourceStore.listRecoveryCandidates(Date.now()).items).toEqual([]);
  expect(listRunnableAppTaskIds(f.config)).toEqual([]);
  expect(f.config.resourceStore.nextDueAt()).toBeNull();
  expect(() => f.claim()).toThrow("attention");
  const task = f.config.resourceStore.readTask("work")!;
  const input = { appId: "sample", taskId: "work", expectedGeneration: task.metadata.generation,
    expectedResourceVersion: task.metadata.resourceVersion, controlKey: "reviewed-retry" };
  const receipt = retryFailedAppTask(f.config, input);
  expect(retryFailedAppTask(f.config, input)).toEqual(receipt);
  f.reopen();
  const repaired = f.claim();
  completeAppTask(f.config, repaired, { summary: "Verified replacement measurement", result: { value: 17 } });
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure"))
    .toMatchObject({ attemptId: repaired.attemptId, result: { value: 17 } });
  expect(f.config.resourceStore.readTask("work")!.status.retryExhausted).toBeUndefined();
  expect(f.config.resourceStore.readAttempt(last!.attemptId)).toEqual(exhausted);
});

it("lets a fresh human ask run once on an exhausted Task without renewing it through replay", () => {
  const f = fixture(1);
  failAppTaskAttempt(f.config, f.claim(), "Source unavailable");
  admitHuman(f);
  f.reopen();
  const next = f.claim();
  expect(next.events.some(({ event }) => JSON.stringify(event).includes("correction"))).toBe(true);
  reportAppTaskFailure(f.config, next, { summary: "Still unavailable", facts: ["source:down"] });
  admitHuman(f);
  f.reopen();
  expect(f.config.resourceStore.readTask("work")!.status.executionFailures).toBe(2);
  expect(() => f.claim()).toThrow("attention");
  admitHuman(f, "use-working-source");
  completeAppTask(f.config, f.claim(), { summary: "Recovered and answered both asks" });
  expect(f.config.resourceStore.readTask("work")!.status.retryExhausted).toBeUndefined();
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")).not.toBeNull();
});

it("keeps Condition checks paced while exhaustion blocks attempts and duplicate Condition wakes", () => {
  setSystemTime(new Date("2026-10-16T00:00:00Z"));
  const f = fixture(1);
  deferAppTask(f.config, f.claim(), { disposition: "waiting", continue: true, summary: "Review pending",
    conditions: [{ id: "review", type: "review.updated", subject: "review:one", expected: true, owner: "app:reviewer" }] });
  failAppTaskAttempt(f.config, f.claim(), "Another operation failed");
  f.reopen();
  expect(f.config.resourceStore.readTaskConditions("work")).toHaveLength(1);
  const due = f.config.resourceStore.nextDueAt()!;
  expect(due).toBe(Date.now() + 300_000);
  setSystemTime(due);
  recordAppTaskTrigger(f.config, "work", { type: "review.updated", eventId: 2 });
  expect(() => f.claim()).toThrow("attention");
  expect(f.config.resourceStore.nextDueAt()).toBe(Date.now() + 300_000);
  expect(listRunnableAppTaskIds(f.config)).toEqual([]);
});

it.each(["exhausted", "other-attention", "cancelled"] as const)(
  "retains live Condition facts for exhausted Tasks without allowing execution (%s)", async (state) => {
    const f = fixture(1);
    deferAppTask(f.config, f.claim(), { disposition: "waiting", continue: true, summary: "Review pending",
      conditions: [{ id: "review", type: "review.updated", subject: "id:one",
        expected: { field: "status", equals: "approved" }, owner: "app:reviewer" }] });
    if (state === "other-attention") {
      f.config.resourceStore.db.prepare(`UPDATE app_tasks SET phase = 'attention',
        resource_json = json_set(resource_json, '$.status.phase', 'attention') WHERE task_id = 'work'`).run();
    } else {
      failAppTaskAttempt(f.config, f.claim(), "Another operation failed");
      if (state === "cancelled") {
        const task = f.config.resourceStore.readTask("work")!;
        cancelAppTask(f.config, { appId: "sample", taskId: "work", reason: "Owner withdrew work",
          expectedGeneration: task.metadata.generation, expectedResourceVersion: task.metadata.resourceVersion });
      }
    }
    f.reopen();
    const before = f.config.resourceStore.readTask("work")!;
    const attempts = f.config.resourceStore.db.prepare("SELECT count(*) AS n FROM app_task_attempts").get();
    const event = { type: "review.updated", eventId: 9001, data: { id: "one", status: "approved" } };
    const eligible = state === "exhausted" ? ["work"] : [];
    expect(f.config.resourceStore.readConditionRoutes(event.type).flatMap((route) => route.taskIds)).toEqual(eligible);
    expect(f.config.resourceStore.readConditionRoutes(event.type, ["work"]).flatMap((route) => route.taskIds)).toEqual(eligible);
    expect(f.config.resourceStore.readConditionRoutesForAllApps(event.type, ["id:one"]).flatMap((route) => route.taskIds))
      .toEqual(eligible);
    expect(matchingAppTaskConditionTaskIds(f.config, event)).toEqual(eligible);
    const wakes = trackAppTaskConditionEventForTasks(f.config, event, ["work"]);
    expect(wakes).toEqual(state === "exhausted" ? [{ conditionId: "review", taskId: "work" }] : []);
    if (state !== "exhausted") return;
    expect(f.config.resourceStore.readTaskConditions("work")[0]?.status)
      .toMatchObject({ state: "true", observed: { eventType: "review.updated", state: "approved" } });
    await runWithoutExecution(f);
    f.reopen(); // Observation survives even when the original event is unavailable for replay.
    expect(f.config.resourceStore.readTaskConditions("work")[0]?.status.state).toBe("true");
    expect(f.config.resourceStore.readTask("work")?.status).toMatchObject({
      phase: "attention", retryExhausted: before.status.retryExhausted,
    });
    expect(() => f.claim()).toThrow("attention");
    expect(listRunnableAppTaskIds(f.config)).toEqual([]);
    expect(f.config.resourceStore.db.prepare("SELECT count(*) AS n FROM app_task_attempts").get()).toEqual(attempts);
  },
);

it("does not charge unavailable-agent checks to the execution allowance", () => {
  const f = fixture(1);
  for (let checks = 1; checks <= 5; checks++) {
    expect(claimObservedAppTask(f.config, { taskId: "work", appAgent: "owner", handler: "agent", isAgentRunnable: () => false }).kind)
      .toBe("attention");
    expect(f.config.resourceStore.readTask("work")!.status).toMatchObject({ admissionFailures: checks });
    expect(f.config.resourceStore.readTask("work")!.status.executionFailures).toBeUndefined();
    setSystemTime(f.config.resourceStore.nextDueAt()!);
    f.reopen();
  }
  failAppTaskAttempt(f.config, f.claim(), "Real attempt failed");
  expect(f.config.resourceStore.readTask("work")!.status).toMatchObject({ executionFailures: 1, phase: "attention" });
});

it("rolls back exhaustion and its caller report together on a failed commit", () => {
  const f = fixture(1);
  const claim = f.claim();
  const commit = spyOn(f.config.resourceStore, "commit").mockImplementationOnce(() => { throw new Error("Storage unavailable"); });
  expect(() => failAppTaskAttempt(f.config, claim, "Source unavailable")).toThrow("Storage unavailable");
  commit.mockRestore();
  f.reopen();
  expect(f.config.resourceStore.readTask("work")!.status.retryExhausted).toBeUndefined();
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure", "failure")).toBeNull();
  expect(failAppTaskAttempt(f.config, claim, "Source unavailable").status).toBe("exhausted");
});

it("returns an interrupted human claim to exhausted attention and preserves cancellation fences", () => {
  const f = fixture(1);
  const original = f.claim();
  failAppTaskAttempt(f.config, original, "Source unavailable");
  for (let index = 0; index < 18; index++) {
    admitHuman(f, `interrupted-${index}`);
    const interrupted = f.claim();
    expect(releaseStaleAppTaskResult(f.config, interrupted).status).toBe("released");
  }
  f.reopen();
  expect(f.config.resourceStore.readTaskContext({ taskIds: ["work"] }).attempts?.[original.attemptId]).toBeUndefined();
  expect(f.config.resourceStore.readAttempt(original.attemptId)?.state).toBe("failed");
  const task = f.config.resourceStore.readTask("work")!;
  expect(task.status).toMatchObject({ phase: "attention", executionFailures: 1 });
  expect(() => f.claim()).toThrow("attention");
  retryFailedAppTask(f.config, { appId: "sample", taskId: "work", expectedGeneration: task.metadata.generation,
    expectedResourceVersion: task.metadata.resourceVersion });
  const next = f.claim();
  failAppTaskAttempt(f.config, next, "Still unavailable");
  const failed = f.config.resourceStore.readTask("work")!;
  cancelAppTask(f.config, { appId: "sample", taskId: "work", expectedGeneration: failed.metadata.generation,
    expectedResourceVersion: failed.metadata.resourceVersion, reason: "Stop recovery" });
  const closed = f.config.resourceStore.readTask("work")!;
  expect(() => retryFailedAppTask(f.config, { appId: "sample", taskId: "work", expectedGeneration: closed.metadata.generation,
    expectedResourceVersion: closed.metadata.resourceVersion })).toThrow("cancelled");
  expect(failAppTaskAttempt(f.config, next, "Late callback").status).toBe("superseded");
});

it("includes the latest human correction in the single allowed claim despite an older failed human backlog", () => {
  const f = fixture(1);
  for (let index = 0; index < 40; index++) admitHuman(f, `old-${index}`);
  failAppTaskAttempt(f.config, f.claim(), "Source unavailable");
  admitHuman(f, "latest-correction");
  const fresh = f.claim();
  expect(fresh.events).toHaveLength(32);
  expect(fresh.events.some(({ event }) => event.data?.request?.source?.id === "latest-correction")).toBe(true);
  expect(fresh.eventsTruncated).toBe(true);
  failAppTaskAttempt(f.config, fresh, "Still unavailable");
  expect(f.config.resourceStore.readTrigger("work")!.events!.filter(({ event }) => event.type === "app.task.requested"))
    .toHaveLength(42);
});


it.each(["error", "incomplete", "legacy-incomplete"] as const)("adopts a lower allowance atomically from retained %s evidence without another attempt", (kind) => {
  setSystemTime(new Date("2026-09-11T00:00:00Z"));
  const f = fixture("unlimited");
  let last;
  for (let index = 0; index < 3; index++) {
    last = f.claim();
    if (kind === "error") failAppTaskAttempt(f.config, last, "Source unavailable");
    else reportAppTaskFailure(f.config, last, { summary: "Partial measurement", facts: ["sample:one"] });
    if (kind === "legacy-incomplete") f.config.resourceStore.db.prepare(
      "UPDATE app_task_attempts SET attempt_json = json_set(attempt_json, '$.acceptedResult.state', 'stopped') WHERE app_id = ? AND attempt_id = ?",
    ).run("sample", last.attemptId);
    setSystemTime(f.config.resourceStore.nextDueAt()!);
  }
  f.config.maxConsecutiveFailures = 2;
  const before = f.config.resourceStore.readTask("work")!;
  const report = readAppTaskAdmissionOutcome(f.config, "work", "ask:measure", "failure");
  const commit = spyOn(f.config.resourceStore, "commit").mockImplementationOnce(() => { throw new Error("Storage unavailable"); });
  expect(() => f.claim()).toThrow("Storage unavailable");
  commit.mockRestore();
  expect(f.config.resourceStore.readTask("work")).toEqual(before);
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure", "failure")).toEqual(report);
  expect(() => f.claim()).toThrow("attention");
  expect(f.config.resourceStore.readTask("work")!.status)
    .toMatchObject({ executionFailures: 3, retryExhausted: { attemptId: last!.attemptId, limit: 2, failures: 3 } });
  const exhausted = readAppTaskAdmissionOutcome(f.config, "work", "ask:measure", "failure")!;
  expect(exhausted.reportRevision).toBe(report!.reportRevision! + 1);
  expect(exhausted.summary).toContain("Automatic retries exhausted");
  expect(() => f.claim()).toThrow("attention");
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure", "failure")).toEqual(exhausted);
  f.reopen(); // Returning to unlimited cannot reopen the retained episode.
  expect(() => f.claim()).toThrow("attention");
  expect(readAppTaskAdmissionOutcome(f.config, "work", "ask:measure")).toBeNull();
  admitHuman(f);
  expect(f.claim().events.some(({ event }) => event.idempotencyKey === "human:correction")).toBe(true);
});

it.each([false, true])("reports a lowered allowance to the accepted live-input scope (includes original=%s)", (includeOriginal) => {
  const worker = fixture("unlimited");
  const caller = fixture();
  const claim = worker.claim();
  const admit = (id: string) => admitTaskInput(worker.config, {
    appId: "sample", attachment: { kind: "existing", taskId: "work" }, idempotencyKey: `ask:${id}`,
    inputContext: { id, source: { kind: "app", id: "caller" }, input: { kind: "measure", data: { sample: id } } },
  });
  admit("live");
  const inputKeys = includeOriginal ? ["ask:measure", "ask:live"] : ["ask:live"];
  reportAppTaskFailure(worker.config, claim, { summary: "Both sources inspected; measurements remain incomplete",
    facts: ["live-input:inspected"], inputKeys });
  const accepted = worker.config.resourceStore.readAttempt(claim.attemptId)?.acceptedResult;
  expect(accepted?.inputKeys).toEqual(inputKeys);
  admit("unconsidered");
  const condition = { id: "app-request:live", type: "app.dependency.updated", subject: "id:live",
    expected: { field: "status", equals: "done" }, owner: "app:sample" };
  deferAppTask(caller.config, caller.claim(), { disposition: "waiting", summary: "Wait for measurement", conditions: [condition] });
  const feedback = () => {
    const report = readAppTaskAdmissionOutcome(worker.config, "work", "ask:live", "failure")!;
    return { type: "app.dependency.updated", data: {
      id: "live", kind: "app", status: "blocked", reportKind: "failure",
      reportAttemptId: report.attemptId, reportRevision: report.reportRevision, summary: report.summary,
    } };
  };
  const prior = feedback();
  expect(trackAppTaskConditionEventForTasks(caller.config, prior, ["work"]))
    .toEqual([{ taskId: "work", conditionId: condition.id }]);
  deferAppTask(caller.config, caller.claim(), { disposition: "waiting", summary: "Failure considered; await recovery" });
  expect(trackAppTaskConditionEventForTasks(caller.config, prior, ["work"])).toEqual([]);
  worker.reopen();
  worker.config.maxConsecutiveFailures = 1;
  expect(() => worker.claim()).toThrow("attention");
  const exhausted = feedback();
  expect(exhausted.data.reportRevision).toBe(prior.data.reportRevision! + 1);
  expect(exhausted.data.summary).toContain("Automatic retries exhausted");
  expect(trackAppTaskConditionEventForTasks(caller.config, exhausted, ["work"]))
    .toEqual([{ taskId: "work", conditionId: condition.id }]);
  expect(caller.config.resourceStore.readTaskConditions("work")[0]?.status).toMatchObject({
    state: "false", reports: { failure: { reportRevision: exhausted.data.reportRevision } },
  });
  expect(worker.config.resourceStore.readAttempt(claim.attemptId)?.acceptedResult).toEqual(accepted);
  expect(readAppTaskAdmissionOutcome(worker.config, "work", "ask:measure", "failure")?.reportRevision ?? null)
    .toBe(includeOriginal ? exhausted.data.reportRevision! : null);
  expect(readAppTaskAdmissionOutcome(worker.config, "work", "ask:unconsidered", "failure")).toBeNull();
  expect(readAppTaskAdmissionOutcome(worker.config, "work", "ask:live")).toBeNull();
  worker.reopen();
  expect(() => worker.claim()).toThrow("attention");
  expect(feedback()).toEqual(exhausted);
});

it("records exhaustion before a fresh human claim without spending its recovery opportunity", () => {
  const f = fixture("unlimited");
  const failed = f.claim();
  failAppTaskAttempt(f.config, failed, "Source unavailable");
  f.config.maxConsecutiveFailures = 1;
  admitHuman(f);
  const recovery = f.claim();
  expect(recovery.events.some(({ event }) => event.idempotencyKey === "human:correction")).toBe(true);
  expect(f.config.resourceStore.readTask("work")!.status)
    .toMatchObject({ executionFailures: 1, retryExhausted: { attemptId: failed.attemptId, limit: 1 } });
  expect(failAppTaskAttempt(f.config, recovery, "Still unavailable").status).toBe("exhausted");
  expect(() => f.claim()).toThrow("attention");
});

it.each(["agent", "workflow:repair", "executor:script"])(
  "recovers a dead %s worker without a session while preserving exhaustion", async (handler) => {
    const f = fixture(1);
    const failed = f.claim();
    failAppTaskAttempt(f.config, failed, "Source unavailable");
    admitHuman(f);
    const claim = f.claim(handler);
    const active = f.config.resourceStore.readAttempt(claim.attemptId)!;
    const run = () => runWithoutExecution(f);
    setSystemTime(Date.parse(active.lease!.expiresAt) + 1);
    expect(await run()).toEqual([]); // This runtime still owns the attempt.
    active.runtimeId = "dead-worker";
    active.lease!.runtimeId = "dead-worker";
    f.config.resourceStore.commit({
      fences: [{ taskId: "work", resourceVersion: f.config.resourceStore.readTask("work")!.metadata.resourceVersion }],
      attempts: [active],
    });
    f.reopen();
    setSystemTime(Date.parse(active.lease!.expiresAt) - 1);
    expect(await run()).toEqual([]); // A different runtime cannot steal a fresh lease.
    expect(f.config.resourceStore.readTask("work")!.status.currentAttemptId).toBe(claim.attemptId);
    setSystemTime(Date.parse(active.lease!.expiresAt) + 1);
    expect(await run()).toContain("work");
    const task = f.config.resourceStore.readTask("work")!;
    expect(task.status).toMatchObject({ phase: "attention", executionFailures: 1, retryExhausted: { attemptId: failed.attemptId } });
    expect(task.status.currentAttemptId).toBeUndefined();
    expect(f.config.resourceStore.readAttempt(claim.attemptId)).toMatchObject({
      state: "interrupted", failureReason: "previous-runtime-attempt-requeued",
    });
    expect(f.config.resourceStore.readAttempt(claim.attemptId)?.summary).toContain("automatic retries remain exhausted");
    expect(f.config.resourceStore.readTrigger("work")!.events!.some(({ event }) => event.idempotencyKey === "human:correction")).toBe(true);
    expect(await run()).toEqual([]);
    expect(() => f.claim()).toThrow("attention");
    retryFailedAppTask(f.config, { appId: "sample", taskId: "work", expectedGeneration: task.metadata.generation,
      expectedResourceVersion: task.metadata.resourceVersion });
    expect(f.claim().taskId).toBe("work");
  },
);

it("leaves a concurrently attached session to the existing session recovery checks", async () => {
  const f = fixture(1);
  failAppTaskAttempt(f.config, f.claim(), "Source unavailable");
  admitHuman(f);
  const claim = f.claim();
  const active = f.config.resourceStore.readAttempt(claim.attemptId)!;
  active.runtimeId = "previous-worker";
  active.lease!.runtimeId = "previous-worker";
  f.config.resourceStore.commit({
    fences: [{ taskId: "work", resourceVersion: f.config.resourceStore.readTask("work")!.metadata.resourceVersion }],
    attempts: [active],
  });
  setSystemTime(Date.parse(active.lease!.expiresAt) + 1);
  const read = f.config.resourceStore.readAttempt.bind(f.config.resourceStore);
  const attach = spyOn(f.config.resourceStore, "readAttempt").mockImplementationOnce((id) => {
    const before = read(id);
    active.metadata.resourceVersion++;
    active.sessionId = active.lease!.sessionId = "concurrent-session";
    f.config.resourceStore.commit({
      fences: [{ taskId: "work", resourceVersion: f.config.resourceStore.readTask("work")!.metadata.resourceVersion }],
      attempts: [active],
    });
    return before;
  });
  try {
    expect(await runWithoutExecution(f)).toEqual([]);
  } finally {
    attach.mockRestore();
  }
  expect(f.config.resourceStore.readTask("work")!.status.currentAttemptId).toBe(claim.attemptId);
  expect(read(claim.attemptId)).toMatchObject({ state: "running", sessionId: "concurrent-session" });
});

it("recovers an expired terminal session from a running human-authorized claim without renewing exhaustion", async () => {
  const f = fixture(1);
  failAppTaskAttempt(f.config, f.claim(), "Source unavailable");
  admitHuman(f);
  const claim = f.claim();
  recordAppTaskAttemptSession(f.config, claim, "human-recovery-session");
  const attempt = f.config.resourceStore.readAttempt(claim.attemptId)!;
  setSystemTime(Date.parse(attempt.lease!.expiresAt) + 1);
  expect(claimObservedAppTask(f.config, { taskId: "work", appAgent: "owner", handler: "agent" }))
    .toMatchObject({ kind: "busy", attemptId: claim.attemptId });
  const interrupted: string[] = [];
  const root = f.config.appDir;
  const recovered = await runTaskAttempt({
    taskId: "work",
    descriptor: { id: "sample", appDir: root, projectDir: root, agent: "owner", reconciliationPaused: false,
      resourceStore: f.config.resourceStore,
      app: defineApp({ id: "sample", version: 1, agent: "owner", inputSchema: Type.Object({}), tasks: { maxConsecutiveFailures: 1 } }) },
    opts: { projectsRoot: root, projectRoot: root, persistDir: root, bus: new EventBus(), hostCapacity: new HostCapacity(1),
      sessions: { read: () => ({ status: "done" }), isLive: () => false,
        lastActivityAt: () => null, workflowInterrupted: () => false,
        interrupt: (id) => { interrupted.push(id); return true; } } },
    dispatch: { enqueuedAt: Date.now(), startedAt: Date.now(), readyWaitMs: 0, lane: "normal" },
    reportTiming: () => { throw new Error("Recovery must not start another attempt"); },
  });
  expect(recovered).toContain("work");
  expect(interrupted).toEqual(["human-recovery-session"]);
  expect(f.config.resourceStore.readAttempt(claim.attemptId)?.state).toBe("interrupted");
  const task = f.config.resourceStore.readTask("work")!;
  expect(task.status).toMatchObject({ phase: "attention", executionFailures: 1 });
  expect(task.status.currentAttemptId).toBeUndefined();
  retryFailedAppTask(f.config, { appId: "sample", taskId: "work", expectedGeneration: task.metadata.generation,
    expectedResourceVersion: task.metadata.resourceVersion });
  expect(f.claim().taskId).toBe("work");
});

it("paces modelRateLimited via runTaskAttempt along 2m..60m without exhausting, while unflagged HTTP 429 and prior exhaustion hold", async () => {
  let cursor = Date.parse("2026-11-30T02:00:00Z");
  setSystemTime(new Date(cursor));
  const f = fixture(2);
  // Seed accepted prior facts so we verify a 429 deferral never overwrites accepted Task facts or observedGeneration.
  const seeded = f.claim();
  completeAppTask(f.config, seeded, { summary: "Baseline measurement", facts: ["accepted-fact:v1"], result: { value: 42 } });
  admitTaskInput(f.config, { appId: "sample", attachment: { kind: "existing", taskId: "work" },
    idempotencyKey: "ask:second", inputContext: { id: "second", source: { kind: "app", id: "caller" },
      input: { kind: "measure", data: { sample: "two" } } } });
  const root = f.config.appDir;
  const bus = new EventBus();
  const reconciled: Array<Record<string, unknown>> = [];
  bus.subscribe((ev) => { if (ev.type === "project.task.reconciled") reconciled.push(ev.data as Record<string, unknown>); });

  let modelRateLimited = true;
  const runOnce = () => runTaskAttempt({
    taskId: "work",
    descriptor: { id: "sample", appDir: root, projectDir: root, agent: "owner", reconciliationPaused: false,
      resourceStore: f.config.resourceStore,
      app: defineApp({ id: "sample", version: 1, agent: "owner", inputSchema: Type.Object({}), tasks: { maxConsecutiveFailures: 2 } }) },
    opts: { projectsRoot: root, projectRoot: root, persistDir: root, bus, hostCapacity: new HostCapacity(1),
      agents: { available: () => true, prepare: async () => true, role: (agent) => ({ agent, instructions: "Owner" }), snapshot() { return this; },
        execute: async () => ({
          handlerResult: { state: "error" as const, summary: "HTTP 429 rate_limit_error", facts: ["session-breadcrumb:s-429"], actions: [] },
          runId: "s-429", executionFailed: true, ...(modelRateLimited ? { modelRateLimited: true as const } : {}),
        }) } },
    dispatch: { enqueuedAt: cursor, startedAt: cursor, readyWaitMs: 0, lane: "normal" },
    reportTiming: () => {},
  });

  for (const [idx, delayMs] of [2 * 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000].entries()) {
    setSystemTime(new Date(cursor));
    await runOnce();
    const t = f.config.resourceStore.readTask("work")!;
    expect(t.status).toMatchObject({ phase: "pending", rateLimitDeferrals: idx + 1, executionRetryAt: cursor + delayMs, facts: ["accepted-fact:v1"] });
    expect(t.status.executionFailures).toBeUndefined();
    expect(reconciled.at(-1)).toMatchObject({ disposition: "deferred", retryAt: cursor + delayMs });
    cursor += delayMs;
  }
  expect(f.config.resourceStore.db.prepare("SELECT status FROM app_inbox_items WHERE idempotency_key = 'ask:second'").get())
    .not.toEqual({ status: "done" });

  const cooling = f.config.resourceStore.readTask("work")!;
  retryFailedAppTask(f.config, { appId: "sample", taskId: "work", expectedGeneration: cooling.metadata.generation, expectedResourceVersion: cooling.metadata.resourceVersion });
  expect(f.config.resourceStore.readTask("work")!.status.rateLimitDeferrals).toBeUndefined();

  // Unflagged business HTTP 429 control uses ordinary 30s retry -> attention at maxConsecutiveFailures=2.
  modelRateLimited = false;
  setSystemTime(new Date(cursor));
  await runOnce();
  const afterBiz1 = f.config.resourceStore.readTask("work")!;
  expect(afterBiz1.status).toMatchObject({ phase: "pending", executionFailures: 1, executionRetryAt: cursor + 30_000 });
  setSystemTime(new Date((cursor = afterBiz1.status.executionRetryAt!)));
  await runOnce();
  expect(f.config.resourceStore.readTask("work")!.status).toMatchObject({ phase: "attention", executionFailures: 2 });

  // Human-authorized claim hitting LLM 429 on an already-exhausted Task returns cleanly to attention.
  modelRateLimited = true;
  admitHuman(f);
  await runOnce();
  expect(f.config.resourceStore.readTask("work")!.status).toMatchObject({ phase: "attention", executionFailures: 2 });
  expect(f.config.resourceStore.readTask("work")!.status.retryExhausted).toBeDefined();
});
