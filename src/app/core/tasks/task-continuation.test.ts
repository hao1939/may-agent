import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { defineApp, defineObserver, Type } from "@may-agent/sdk/app";
import { createAgentRun, currentAgentSessionId } from "@may-agent/sdk/runtime";
import { mockModel } from "@may-agent/sdk/testing";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { usageReply } from "../../../../test/fixtures/execution-usage.js";
import { fakeModel } from "../../../../test/fixtures/model.js";
import { SubagentManager } from "../../../lib/manager.js";
import { DbWriter } from "../../../lib/db-writer.js";
import { closeDb, getDb } from "../../../lib/db/connection.js";
import { createTaskAgentRunner } from "../../adapters/executors/managed-agent.js";
import { EVENT_ROW_ID, EventBus } from "../events/bus.js";
import { HostCapacity } from "../scheduling/host-capacity.js";
import { runTaskAttempt } from "./attempt-runner.js";
import { runTaskAgent, runTaskExecutorAttempt, type TaskAttemptInput } from "./attempt-execution.js";
import { applyTaskChanges } from "./task-changes.js";
import { recoverTaskConditions } from "./dependency-admission.js";
import { AppTaskResourceStore } from "../state/app-task-resource-store.js";
import { admitTaskInput } from "../state/inbox.js";
import { appTaskTestContext } from "./app-task-test-support.js";
import { trackAppTaskConditionEventForTasks } from "./app-task-condition-tracker.js";
import { readAppTaskReconciliationEvents } from "./app-task-context.js";
import {
  appTaskContext,
  claimObservedAppTask,
  deferAppTask,
  completeAppTask,
  cancelAppTask,
  observeAppTaskIntent,
  readAppTaskAdmissionOutcome,
  retryFailedAppTask,
} from "./app-task-reconciler.js";

afterEach(() => setSystemTime());

test("owner, workflow and helper share attempt identity and stop before model call 1201", async () => {
  const root = mkdtempSync(join(tmpdir(), "task-model-fuse-"));
  const db = getDb(root);
  const resourceStore = AppTaskResourceStore.fromDb(db, "sample");
  const config = appTaskTestContext({ appDir: root, agent: "owner", resourceStore,
    tree: { root_task_id: "root", groups: { root: { id: "root", parent_id: null } } } });
  const manager = new SubagentManager({ persistDir: root });
  try {
    const agentDir = join(root, "owner");
    mkdirSync(join(agentDir, "workflows"), { recursive: true });
    writeFileSync(join(agentDir, "workflows", "measure.ts"), `
      export const name = "measure";
      export const description = "Ask for a measurement";
      export async function execute(ctx) {
        const result = await ctx.call("sample/helper", { prompt: "Measure on attempt " + ctx.task.attemptNumber });
        return ctx.done(result.summary);
      }
    `);
    const calls: string[] = [];
    const common = { description: "fixture", domain: "test", appLocal: true, projectId: "sample", projectRoot: root };
    manager.register({ ...common, name: "helper", tools: [],
      model: Object.assign(mockModel(({ userMessages }) => {
        calls.push(userMessages.join("\n"));
        return { finish: { summary: "Measured" } };
      }), fakeModel()) });
    manager.register({ ...common, name: "owner", agentDir,
      tools: [manager.createAgentsTool({ getCallerSessionId: () => currentAgentSessionId("owner") })],
      model: Object.assign(mockModel(({ toolResults }) => {
        calls.push("owner");
        if (calls.length > 3) throw new Error(`Unexpected model call: ${toolResults.at(-1)?.text}`);
        if (calls.length > 1) return { finish: { summary: "Checked", facts: ["Measured"] } };
        return { toolCalls: [{ name: "agents", input: { action: "call", agent: "sample/measure", input: { prompt: "Check" } } }] };
      }), fakeModel()) });
    observeAppTaskIntent(config, { appAgent: "owner",
      intent: { id: "work", parentId: "root", outcome: "Check", acceptance: ["Measured"] } });
    admitTaskInput(config, { appId: "sample", attachment: { kind: "existing", taskId: "work" },
      idempotencyKey: "ask", inputContext: { id: "ask", source: { kind: "app", id: "caller" },
        input: { kind: "message", data: { message: "Check" } } } });
    db.exec("UPDATE app_tasks SET model_calls = 1198 WHERE task_id = 'work'");
    for (let n = 0; n < 3; n++) {
      const claim = claimObservedAppTask(config, { taskId: "work", appAgent: "owner", handler: "auto" });
      if (claim.kind !== "claimed") throw new Error(claim.kind);
      deferAppTask(config, claim, { disposition: "waiting", continue: true, summary: "Resume" });
    }
    const run = () => runTaskAttempt({
      taskId: "work",
      descriptor: { id: "sample", agent: "owner", appDir: root, projectDir: root, resourceStore, reconciliationPaused: false,
        app: defineApp({ id: "sample", version: 1, agent: "owner", inputSchema: Type.Object({}),
          tasks: { maxConsecutiveFailures: "unlimited" } }) },
      opts: { projectRoot: root, projectsRoot: root, persistDir: root, bus: new EventBus(),
        agents: createTaskAgentRunner({ manager }), hostCapacity: new HostCapacity(1) },
      dispatch: { enqueuedAt: 1, startedAt: 2, readyWaitMs: 1, lane: "normal" }, reportTiming() {},
    });
    await run();
    const task = resourceStore.readTask("work")!;
    expect(calls).toEqual(["owner", expect.stringContaining("Measure on attempt 4")]);
    expect(task.status.phase).toBe("attention");
    expect(task.status.summary).toContain("model call limit (1200)");
    expect(readAppTaskAdmissionOutcome(config, "work", "ask")).toBeNull();
    const failure = readAppTaskAdmissionOutcome(config, "work", "ask", "failure");
    expect(failure?.summary).toContain("model call limit (1200)");
    expect(failure?.summary).not.toContain("unsuccessful attempts");
    await run();
    expect(calls).toHaveLength(2);
    const retry = { appId: "sample", taskId: "work", expectedGeneration: task.metadata.generation,
      expectedResourceVersion: task.metadata.resourceVersion };
    expect(() => retryFailedAppTask(config, retry)).toThrow("explicit operator retry required");
    retryFailedAppTask(config, { ...retry, operatorRetry: true });
    await run();
    expect(calls).toHaveLength(3);
    expect(readAppTaskAdmissionOutcome(config, "work", "ask")?.state).toBe("converged");
  } finally {
    for (const session of manager.status()) manager.cancel(session.sessionId);
    await Promise.allSettled(manager.status().map((session) => manager.waitFor(session.sessionId)));
    resourceStore.close();
    closeDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["finish", "close"])("continuation survives reopen and retains the original input through %s", (end) => {
  const root = mkdtempSync(join(tmpdir(), "task-continuation-"));
  const databasePath = join(root, "state.db");
  let config = appTaskTestContext({
    appDir: root,
    databasePath,
    agent: "owner",
    maxConcurrent: 1,
    tree: { root_task_id: "root", groups: { root: { id: "root", parent_id: null } } },
  });
  try {
    observeAppTaskIntent(config, {
      appAgent: "owner",
      intent: {
        id: "parent",
        parentId: "root",
        outcome: "Review and prepare",
        acceptance: ["result reviewed"],
        agent: "owner",
      },
    });
    admitTaskInput(config, {
      appId: "sample",
      attachment: { kind: "existing", taskId: "parent" },
      idempotencyKey: "original",
      inputContext: { id: "original", source: { kind: "human", id: "operator" }, input: { kind: "work", data: {} } },
    });
    const claim = () => claimObservedAppTask(config, { taskId: "parent", appAgent: "owner", handler: "agent" });
    const first = claim();
    if (first.kind !== "claimed") throw new Error(first.kind);
    const wait = {
      id: "result",
      type: "pipeline.state",
      subject: "id:42",
      expected: "complete",
      owner: "app:ci",
    };
    expect(
      deferAppTask(config, first, {
        disposition: "waiting",
        continue: true,
        summary: "Prepare independent notes next",
        facts: ["review:requested"],
        conditions: [wait],
      }).reconcileTaskIds,
    ).toEqual(["parent"]);
    expect(readAppTaskAdmissionOutcome(config, "parent", "original")).toBeNull();
    expect(readAppTaskAdmissionOutcome(config, "parent", "original", "report")).toBeNull();
    const firstResult = config.resourceStore.readAttempt(first.attemptId)?.acceptedResult;
    expect(firstResult).toMatchObject({ state: "waiting", continue: true });
    config.resourceStore.close();
    config = appTaskContext({
      appDir: root,
      projectDir: root,
      agent: "owner",
      maxConcurrent: 1,
      resourceStore: AppTaskResourceStore.openStandalone(databasePath, "sample"),
    });
    const current = config.resourceStore.readTask("parent")!;
    expect(current.status.executionFailures).toBeUndefined();
    expect(current.status.conditionIds).toEqual(["result"]);
    if (end === "close") {
      cancelAppTask(config, {
        appId: "sample",
        taskId: "parent",
        decision: "app-policy", reason: "owner withdrew",
        expectedGeneration: current.metadata.generation,
        expectedResourceVersion: current.metadata.resourceVersion,
      });
      expect(claim().kind).not.toBe("claimed");
      return;
    }
    const next = claim();
    if (next.kind !== "claimed") throw new Error(next.kind);
    expect(next.continuedInputKeys).toContain("original");
    expect(next.attemptId).not.toBe(first.attemptId);
    expect(claim().kind).not.toBe("claimed");
    // Useful preparation still owes the result. Yielding again parks normally.
    deferAppTask(config, next, {
      disposition: "waiting",
      summary: "Notes prepared; now only the review remains",
      facts: ["notes:prepared"],
    });
    expect(claim().kind).toBe("waiting");
    expect(config.resourceStore.readTask("parent")?.status.inputWaits?.original).toBeDefined();
    expect(config.resourceStore.readAttempt(next.attemptId)?.acceptedResult?.continue).toBeUndefined();
    expect(completeAppTask(config, first, { summary: "late", facts: [] }).status).toBe("stale");
    admitTaskInput(config, {
      appId: "sample",
      attachment: { kind: "existing", taskId: "parent" },
      idempotencyKey: "new-question",
      inputContext: {
        id: "new-question",
        source: { kind: "human", id: "operator" },
        input: { kind: "status", data: {} },
      },
    });
    const question = claim();
    if (question.kind !== "claimed") throw new Error(question.kind);
    expect(question.continuedInputKeys ?? []).not.toContain("original");
    completeAppTask(config, question, {
      summary: "Still waiting",
      response: "Notes ready, review pending",
      facts: ["notes:prepared"],
    });
    expect(readAppTaskAdmissionOutcome(config, "parent", "new-question")?.response).toBe("Notes ready, review pending");
    expect(readAppTaskAdmissionOutcome(config, "parent", "original")).toBeNull();
    trackAppTaskConditionEventForTasks(config, { type: "pipeline.state", data: { id: "42", state: "complete" } }, [
      "parent",
    ]);
    const final = claim();
    if (final.kind !== "claimed") throw new Error(final.kind);
    expect(final.continuedInputKeys).toContain("original");
    completeAppTask(config, final, {
      summary: "Reviewed",
      response: "Review and notes complete",
      facts: ["review:complete"],
    });
    expect(readAppTaskAdmissionOutcome(config, "parent", "original")?.response).toBe("Review and notes complete");
  } finally {
    config.resourceStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("continuation can outlive a wait while sleeping still requires a return route", () => {
  const root = mkdtempSync(join(tmpdir(), "task-continuation-admission-"));
  const config = appTaskTestContext({ appDir: root, databasePath: join(root, "state.db"), agent: "owner", maxConcurrent: 1,
    tree: { root_task_id: "root", groups: { root: { id: "root", parent_id: null } } } });
  const claim = (taskId: string) => {
    const result = claimObservedAppTask(config, { taskId, appAgent: "owner", handler: "agent" });
    if (result.kind !== "claimed") throw new Error(result.kind);
    return result;
  };
  const admit = (taskId: string, key: string) => admitTaskInput(config, {
    appId: "sample", attachment: { kind: "existing", taskId }, idempotencyKey: key,
    inputContext: { id: key, source: { kind: "human", id: "operator" },
      input: { kind: "message", data: { text: key } } },
  });
  try {
    observeAppTaskIntent(config, { appAgent: "owner", intent: {
      id: "with-wait", parentId: "root", outcome: "Review and prepare", acceptance: ["Reviewed"],
    } });
    admit("with-wait", "original");
    deferAppTask(config, claim("with-wait"), {
      disposition: "waiting", summary: "Review requested",
      conditions: [{ id: "review", type: "review.completed", subject: "review:candidate",
        expected: true, owner: "human" }],
    });
    admit("with-wait", "progress");
    const progress = claim("with-wait");
    deferAppTask(config, progress, {
      disposition: "waiting", report: true, continue: true,
      summary: "Review is blocked; independent checks started", facts: ["checks:started"],
    });
    expect(config.resourceStore.readAttempt(progress.attemptId)?.acceptedResult)
      .toMatchObject({ state: "waiting", report: true, continue: true });
    expect(readAppTaskAdmissionOutcome(config, "with-wait", "progress", "report"))
      .toMatchObject({ state: "waiting", summary: "Review is blocked; independent checks started" });
    expect(config.resourceStore.readTask("with-wait")?.status)
      .toMatchObject({ phase: "pending", conditionIds: ["review"] });
    trackAppTaskConditionEventForTasks(config, {
      type: "review.completed", data: { review: "candidate", state: true },
    }, ["with-wait"]);
    const continued = claim("with-wait");
    deferAppTask(config, continued, { disposition: "waiting", continue: true,
      summary: "Review arrived; finish independent checks next", facts: ["review:complete"] });
    expect(config.resourceStore.readTask("with-wait")?.status).toMatchObject({ phase: "pending" });
    expect(config.resourceStore.readTask("with-wait")?.status.conditionIds).toEqual([]);
    completeAppTask(config, claim("with-wait"), {
      summary: "Review and independent checks complete", response: "Complete", facts: ["checks:complete"],
    });

    observeAppTaskIntent(config, { appAgent: "owner", intent: {
      id: "without-wait", parentId: "root", outcome: "Do bounded work", acceptance: ["Done"],
    } });
    admit("without-wait", "start");
    const noWait = claim("without-wait");
    deferAppTask(config, noWait, { disposition: "waiting", continue: true,
      summary: "Continue useful work without inventing a wait", facts: ["step:complete"] });
    expect(config.resourceStore.readAttempt(noWait.attemptId)?.acceptedResult)
      .toMatchObject({ state: "waiting", continue: true });
    expect(config.resourceStore.readTask("without-wait")?.status.phase).toBe("pending");
    const finalPass = claim("without-wait");
    expect(() => deferAppTask(config, finalPass, { disposition: "waiting",
      summary: "No work or return route remains", facts: ["step:complete"] }))
      .toThrow("requires at least one exact Condition");
    expect(config.resourceStore.readAttempt(finalPass.attemptId)?.acceptedResult).toBeUndefined();
  } finally {
    config.resourceStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("omitted declarations preserve deadlines without attaching unrelated Conditions or spinning a consumed deadline", () => {
  const root = mkdtempSync(join(tmpdir(), "task-input-wait-correlation-"));
  const config = appTaskTestContext({
    appDir: root,
    databasePath: join(root, "state.db"),
    agent: "owner",
    maxConcurrent: 1,
    tree: { root_task_id: "root", groups: { root: { id: "root", parent_id: null } } },
  });
  const admit = (key: string) =>
    admitTaskInput(config, {
      appId: "sample",
      attachment: { kind: "existing", taskId: "work" },
      idempotencyKey: key,
      inputContext: {
        id: key,
        source: { kind: "human", id: "operator" },
        input: { kind: "message", data: { text: key } },
      },
    });
  const claim = () => {
    const result = claimObservedAppTask(config, { taskId: "work", appAgent: "owner", handler: "agent" });
    if (result.kind !== "claimed") throw new Error(result.kind);
    return result;
  };
  const now = 1_800_000_000_000;
  const due = now + 60_000;
  const independent = {
    id: "independent-review",
    type: "review.completed",
    subject: "id:independent",
    expected: "accepted",
    owner: "app:reviewer",
  };
  try {
    setSystemTime(now);
    observeAppTaskIntent(config, {
      appAgent: "owner",
      intent: { id: "work", parentId: "root", outcome: "Answer correlated requests", acceptance: ["Answered"] },
    });
    admit("original");
    deferAppTask(config, claim(), {
      disposition: "waiting",
      summary: "Original input awaits its review",
      conditions: [independent],
      reviewAt: due,
    });

    admit("unrelated-feedback");
    deferAppTask(config, claim(), {
      disposition: "waiting",
      summary: "Feedback does not alter obligations",
    });
    let task = config.resourceStore.readTask("work")!;
    expect(task.status.reviewAt).toBe(due);
    expect(task.status.inputWaits?.original).toEqual({
      taskGeneration: 1,
      conditions: [{ id: independent.id, generation: 1 }],
      reviewAt: due,
    });
    expect(task.status.inputWaits?.["unrelated-feedback"]).toEqual({
      taskGeneration: 1,
      conditions: [],
      reviewAt: due,
    });

    setSystemTime(due);
    const dueClaim = claim();
    expect(dueClaim.continuedInputKeys?.sort()).toEqual(["original", "unrelated-feedback"]);
    deferAppTask(config, dueClaim, {
      disposition: "waiting",
      summary: "Deadline consumed; independent review remains",
    });
    task = config.resourceStore.readTask("work")!;
    expect(task.status.reviewAt).toBeUndefined();
    expect(task.status.inputWaits?.original?.reviewAt).toBeUndefined();
    expect(task.status.inputWaits?.["unrelated-feedback"]?.reviewAt).toBeUndefined();
    expect(task.status.inputWaits?.["unrelated-feedback"]?.conditions).toEqual([]);
    expect(claimObservedAppTask(config, { taskId: "work", appAgent: "owner", handler: "agent" }).kind).toBe("waiting");
    expect(config.resourceStore.nextDueAt()).toBeGreaterThan(due);
  } finally {
    config.resourceStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("converged review preserves retained observations and their independent waits", () => {
  const root = mkdtempSync(join(tmpdir(), "task-converged-condition-review-"));
  const databasePath = join(root, "state.db");
  let config = appTaskTestContext({
    appDir: root,
    databasePath,
    agent: "owner",
    maxConcurrent: 1,
    tree: { root_task_id: "root", groups: { root: { id: "root", parent_id: null } } },
  });
  const claim = () => claimObservedAppTask(config, { taskId: "work", appAgent: "owner", handler: "agent" });
  const startedAt = Date.parse("2026-09-20T00:00:00.000Z");
  const overdue = {
    id: "publication",
    type: "app.dependency.updated",
    subject: "id:publication",
    expected: { field: "status", equals: "done" },
    owner: "app:library",
  };
  const future = {
    id: "independent",
    type: "review.completed",
    subject: "id:independent",
    expected: "done",
    owner: "human",
  };
  const satisfied = {
    id: "already-reviewed",
    type: "review.completed",
    subject: "id:accepted",
    expected: "done",
    owner: "human",
  };
  try {
    setSystemTime(startedAt);
    observeAppTaskIntent(config, {
      appAgent: "owner",
      intent: { id: "work", parentId: "root", outcome: "Review source", acceptance: ["Source reviewed"] },
    });
    const initial = claim();
    if (initial.kind !== "claimed") throw new Error(initial.kind);
    deferAppTask(config, initial, {
      disposition: "waiting",
      summary: "Publication and independent review remain",
      conditions: [overdue, future, satisfied],
    });
    trackAppTaskConditionEventForTasks(config, {
      type: "review.completed",
      data: { id: "accepted", state: "done" },
    }, ["work"]);
    const review = claim();
    if (review.kind !== "claimed") throw new Error(review.kind);
    const before = config.resourceStore.readTaskContext({
      taskIds: ["work"],
      conditionIds: [overdue.id, future.id, satisfied.id],
    });
    const futureBefore = structuredClone(before.conditions?.[future.id]);
    const overdueBefore = structuredClone(before.conditions?.[overdue.id]);

    setSystemTime(startedAt + 600_001);
    completeAppTask(config, review, {
      summary: "Current source review is complete; publication remains pending",
      facts: ["source:unchanged", "publication:pending"],
    });

    const after = config.resourceStore.readTaskContext({
      taskIds: ["work"],
      conditionIds: [overdue.id, future.id, satisfied.id],
    });
    expect(after.resources?.work?.status).toMatchObject({
      phase: "waiting",
      conditionIds: [overdue.id, future.id],
    });
    expect(after.conditions?.[overdue.id]).toEqual(overdueBefore);
    expect(after.conditions?.[future.id]).toEqual(futureBefore);
    expect(after.conditions?.[satisfied.id]).toBeUndefined();
    const recoveryDue = Date.now() + 300_000;
    expect(config.resourceStore.nextDueAt()).toBe(recoveryDue);
    expect(claim().kind).toBe("waiting");

    config.resourceStore.close();
    config = appTaskContext({
      appDir: root,
      projectDir: root,
      agent: "owner",
      maxConcurrent: 1,
      resourceStore: AppTaskResourceStore.openStandalone(databasePath, "sample"),
    });
    expect(config.resourceStore.nextDueAt()).toBe(recoveryDue);
    expect(claim().kind).toBe("waiting");
  } finally {
    config.resourceStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["changed-spec", "replaced-id"])("reconsiders inputs with %s waits after reopen, without answering unrelated input", (change) => {
  const root = mkdtempSync(join(tmpdir(), "task-wait-replacement-"));
  const databasePath = join(root, "state.db");
  let config = appTaskTestContext({
    appDir: root, databasePath, agent: "owner", maxConcurrent: 1,
    tree: { root_task_id: "root", groups: { root: { id: "root", parent_id: null } } },
  });
  const claim = () => {
    const result = claimObservedAppTask(config, { taskId: "work", appAgent: "owner", handler: "agent" });
    if (result.kind !== "claimed") throw new Error(result.kind);
    return result;
  };
  const admit = (key: string) => admitTaskInput(config, {
    appId: "sample", attachment: { kind: "existing", taskId: "work" }, idempotencyKey: key,
    inputContext: { id: key, source: { kind: "human", id: "operator" }, input: { kind: "message", data: { text: key } } },
  });
  const wait = (id: string, expected = "complete") => ({
    id, type: "review.completed", subject: `id:${id}`, expected, owner: "human",
  });
  try {
    observeAppTaskIntent(config, { appAgent: "owner", intent: {
      id: "work", parentId: "root", outcome: "Review requested artifacts", acceptance: ["Reviews returned"], agent: "owner",
    } });
    const independent = wait("independent");
    admit("independent-request");
    deferAppTask(config, claim(), { disposition: "waiting", summary: "Independent review pending", conditions: [independent] });
    const original = wait("review");
    admit("original");
    deferAppTask(config, claim(), { disposition: "waiting", summary: "Review requested", conditions: [independent, original] });
    admit("correction");
    const correction = claim();
    expect(correction.continuedInputKeys ?? []).not.toContain("original");
    const replacement = change === "changed-spec" ? wait("review", "accepted") : wait("replacement", "accepted");
    deferAppTask(config, correction, { disposition: "waiting", summary: "Use corrected review contract", conditions: [independent, replacement] });
    expect(readAppTaskAdmissionOutcome(config, "work", "original")).toBeNull();
    config.resourceStore.close();
    config = appTaskContext({ appDir: root, projectDir: root, agent: "owner", maxConcurrent: 1,
      resourceStore: AppTaskResourceStore.openStandalone(databasePath, "sample") });
    const reconsideration = claimObservedAppTask(config, { taskId: "work", appAgent: "owner", handler: "agent" });
    if (change === "changed-spec") {
      // A changed wait is current work now, not only after another external event.
      expect(reconsideration.kind).toBe("claimed");
      if (reconsideration.kind !== "claimed") throw new Error(reconsideration.kind);
      expect(reconsideration.continuedInputKeys).toEqual(["original"]);
      deferAppTask(config, reconsideration, { disposition: "waiting", summary: "Reviewed the revised requirement", conditions: [replacement] });
      expect(readAppTaskAdmissionOutcome(config, "work", "original")).toBeNull();
    } else expect(reconsideration.kind).toBe("waiting");
    trackAppTaskConditionEventForTasks(config, { type: "review.completed", data: { id: replacement.id, state: "accepted" } }, ["work"]);
    const final = claim();
    const expectedContinued = change === "changed-spec" ? ["correction", "original"] : ["correction"];
    expect(final.continuedInputKeys?.sort()).toEqual(expectedContinued);
    const context = readAppTaskReconciliationEvents(config.resourceStore, final);
    expect(context.continuedInputs?.map(({ event }) => event.data.idempotencyKey).sort()).toEqual(expectedContinued);
    // A later independent ask was not in this execution's context.
    admit("late-question");
    expect(completeAppTask(config, final, { summary: "Reviews accepted", response: "Corrected review complete" }).taskContinues).toBe(true);
    expect(readAppTaskAdmissionOutcome(config, "work", "correction")?.attemptId).toBe(final.attemptId);
    if (change === "changed-spec") {
      expect(readAppTaskAdmissionOutcome(config, "work", "original")?.attemptId).toBe(final.attemptId);
    } else expect(readAppTaskAdmissionOutcome(config, "work", "original")).toBeNull();
    expect(readAppTaskAdmissionOutcome(config, "work", "late-question")).toBeNull();
    const next = claim();
    expect(next.continuedInputKeys ?? []).not.toContain("original");
    completeAppTask(config, next, { summary: "Reviewed new question too", response: "Corrected review complete; independent review pending" });
    expect(readAppTaskAdmissionOutcome(config, "work", "correction")?.attemptId).toBe(final.attemptId);
    expect(readAppTaskAdmissionOutcome(config, "work", "late-question")?.attemptId).toBe(next.attemptId);
    expect(readAppTaskAdmissionOutcome(config, "work", "independent-request")).toBeNull();
    if (change === "changed-spec") {
      expect(readAppTaskAdmissionOutcome(config, "work", "original")?.attemptId).toBe(final.attemptId);
      expect(config.resourceStore.readTask("work")?.status.conditionIds).toEqual(["independent"]);
    } else {
      expect(readAppTaskAdmissionOutcome(config, "work", "original")).toBeNull();
      expect(config.resourceStore.readTask("work")?.status.conditionIds).toEqual(["independent", "review"]);
    }
  } finally {
    config.resourceStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("managed agent receives live soft-deadline [Watcher Notice] and resolves { watch, resource } + afterSeconds without wrapper bloat", async () => {
  const root = mkdtempSync(join(tmpdir(), "task-live-soft-deadline-"));
  const config = appTaskTestContext({
    appDir: root,
    agent: "owner",
    maxConcurrent: 1,
    resourceStore: AppTaskResourceStore.fromDb(getDb(root), "sample"),
    tree: { root_task_id: "root", groups: { root: { id: "root", parent_id: null } } },
  });
  const maxAttemptMs = 2_000;
  const ghObserver = defineObserver({
    id: "github-pull-request",
    type: "sample.github.pull-request.state",
    resourceFormat: "github:owner/repo#number",
    summary: "GitHub PR state and CI checks.",
    description: "Read PR resource github:<owner>/<repo>#<number>.",
    intervalMs: 60_000,
    timeoutMs: 15_000,
    async inspect(resource) {
      return { resource, state: "open", closed: false };
    },
  });
  const milestone = {
    state: "waiting" as const,
    continue: true as const,
    summary: "Diagnosed root cause; checkpointing on soft-deadline notice",
    facts: ["diagnosed:order-tax"],
    result: { checkpoint: "diagnosed-v1" },
  };
  let turnIndex = 0;
  let sawWatcherNotice = false;

  const slowProbeTool = {
    name: "slow_probe",
    label: "Slow Probe",
    description: "Simulates bounded diagnostic work until soft-deadline fires.",
    parameters: Type.Object({}, { additionalProperties: false }),
    execute: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_600));
      return { content: [{ type: "text" as const, text: "probe done" }], details: undefined };
    },
  };

  const manager = new SubagentManager({
    persistDir: root,
    agentRunFactory: (options) =>
      createAgentRun({
        ...options,
        initialState: {
          ...options.initialState,
          tools: [...options.initialState.tools, slowProbeTool as any],
        },
        streamFn: (_model, context) => {
          turnIndex++;
          const userTexts = context.messages
            .filter((m) => m.role === "user")
            .map((m) =>
              typeof m.content === "string"
                ? m.content
                : m.content
                    .filter((p) => p.type === "text")
                    .map((p) => p.text)
                    .join("\n"),
            )
            .join("\n");

          expect(userTexts).not.toContain("executionTimeoutMs=");

          const stream = createAssistantMessageEventStream();
          if (turnIndex === 1) {
            stream.push({
              type: "done",
              reason: "toolUse",
              message: usageReply({
                stopReason: "toolUse",
                content: [{ type: "toolCall", id: "probe-1", name: "slow_probe", arguments: {} }],
              }),
            });
            return stream;
          }
          if (turnIndex === 2) {
            expect(userTexts).toContain("[Watcher Notice: Attempt Deadline Approaching]");
            sawWatcherNotice = true;
            stream.push({
              type: "done",
              reason: "toolUse",
              message: usageReply({
                stopReason: "toolUse",
                content: [{ type: "toolCall", id: "ckpt-1", name: "reconcile", arguments: milestone }],
              }),
            });
            return stream;
          }
          expect(userTexts).toContain("diagnosed-v1");
          expect(userTexts).toContain('AvailableWatchers (`conditions: [{ watch, resource }]`): github-pull-request ("github:owner/repo#number"');
          stream.push({
            type: "done",
            reason: "toolUse",
            message: usageReply({
              stopReason: "toolUse",
              content: [
                {
                  type: "toolCall",
                  id: "watch-pr",
                  name: "reconcile",
                  arguments: {
                    state: "waiting",
                    summary: "Opened PR #660 and watching via github-pull-request",
                    facts: ["pr:660"],
                    afterSeconds: 45,
                    conditions: [{ watch: "github-pull-request", resource: "github:hao1939/may-agent#660" }],
                  },
                },
              ],
            }),
          });
          return stream;
        },
      }),
  });
  manager.register({
    name: "owner",
    description: "Fixture owner",
    domain: "test",
    model: fakeModel(),
    tools: [],
    appLocal: true,
    projectId: "sample",
    projectRoot: root,
  });
  const agents = createTaskAgentRunner({ manager });

  try {
    observeAppTaskIntent(config, {
      appAgent: "owner",
      intent: { id: "work", parentId: "root", outcome: "Patch and land PR #660", acceptance: ["Merged"], agent: "owner" },
    });

    for (let pass = 0; pass < 2; pass++) {
      const claim = claimObservedAppTask(config, { taskId: "work", appAgent: "owner", handler: "agent" });
      if (claim.kind !== "claimed") throw new Error(claim.kind);
      const input = {
        opts: {
          projectRoot: root,
          projectsRoot: root,
          agentsRoot: root,
          sharedRoot: root,
          persistDir: root,
          bus: new EventBus(),
          agents,
        },
        descriptor: {
          id: "sample",
          agent: "owner",
          appDir: root,
          projectDir: root,
          resourceStore: config.resourceStore,
          app: {
            id: "sample",
            version: 1 as const,
            agent: "owner",
            inputSchema: Type.Any(),
            observers: [ghObserver],
            tasks: { maxConcurrent: 1, maxAttemptMs },
          },
        },
        claim,
        executionPaths: { appDir: root, projectDir: root, workspaceDir: root },
        childContext: { live: [], completed: [] },
        taskSnapshot: { live: [], truncated: false },
      } as TaskAttemptInput;

      const beforeMs = Date.now();
      const run = await runTaskExecutorAttempt({
        ...input,
        execute: (attempt, taskEvents, acceptedLiveEventIds) =>
          runTaskAgent({ ...input, attempt, taskEvents, acceptedLiveEventIds }),
      });
      if (run.executionFailed) throw new Error(JSON.stringify(run));

      if (pass === 0) {
        expect(sawWatcherNotice).toBe(true);
        expect(run.handlerResult).toMatchObject(milestone);
        deferAppTask(config, claim, { ...run.handlerResult, disposition: "waiting" });
      } else {
        expect(run.handlerResult.state).toBe("waiting");
        expect(run.handlerResult.reviewAt).toBeGreaterThanOrEqual(beforeMs + 45_000);
        applyTaskChanges({
          opts: input.opts,
          descriptor: input.descriptor,
          claim,
          changes: { conditions: run.handlerResult.conditions, facts: run.handlerResult.facts },
          settle: () => deferAppTask(config, claim, { ...run.handlerResult, disposition: "waiting", conditions: undefined }),
        });
        const persisted = config.resourceStore.readTaskConditions("work");
        expect(persisted).toHaveLength(1);
        expect(persisted[0]?.spec).toMatchObject({
          type: "sample.github.pull-request.state",
          subject: "resource:github:hao1939/may-agent#660",
          mode: "continuous",
          owner: "app:sample",
        });
      }
    }
    expect(turnIndex).toBe(3);
  } finally {
    for (const session of manager.status()) manager.cancel(session.sessionId);
    await Promise.allSettled(manager.status().map((session) => manager.waitFor(session.sessionId)));
    config.resourceStore.close();
    closeDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("afterSeconds-only preflight succeeds and { watch, resource } isolates Tasks, long prefixes, and deliveredFingerprints across redeclaration", async () => {
  const root = mkdtempSync(join(tmpdir(), "task-watch-isolation-"));
  const config = appTaskTestContext({
    appDir: root,
    agent: "owner",
    maxConcurrent: 2,
    resourceStore: AppTaskResourceStore.fromDb(getDb(root), "sample"),
    tree: { root_task_id: "root", groups: { root: { id: "root", parent_id: null } } },
  });
  const ghObserver = defineObserver({
    id: "github-pull-request",
    type: "sample.github.pull-request.state",
    description: "Read PR state.",
    intervalMs: 60_000,
    timeoutMs: 15_000,
    async inspect(resource) {
      return { resource, state: "open", closed: false };
    },
  });
  const descriptor = {
    id: "sample",
    agent: "owner",
    appDir: root,
    projectDir: root,
    resourceStore: config.resourceStore,
    app: {
      id: "sample",
      version: 1 as const,
      agent: "owner",
      inputSchema: Type.Any(),
      observers: [ghObserver],
      tasks: { maxConcurrent: 2 },
    },
  };
  const opts = {
    projectRoot: root,
    projectsRoot: root,
    agentsRoot: root,
    sharedRoot: root,
    persistDir: root,
    bus: new EventBus(),
  };

  try {
    // 1. Validate afterSeconds-only waiting result through runtimeTaskAttempt.validateResult with zero existing Conditions
    observeAppTaskIntent(config, {
      appAgent: "owner",
      intent: { id: "timer-only", parentId: "root", outcome: "Warm cache", acceptance: ["Warm"], agent: "owner" },
    });
    const timerClaim = claimObservedAppTask(config, { taskId: "timer-only", appAgent: "owner", handler: "agent" });
    if (timerClaim.kind !== "claimed") throw new Error(timerClaim.kind);
    await runTaskExecutorAttempt({
      opts: opts as any,
      descriptor: descriptor as any,
      claim: timerClaim,
      executionPaths: { appDir: root, projectDir: root, workspaceDir: root },
      childContext: { live: [], completed: [] },
      taskSnapshot: { live: [], truncated: false },
      execute: async (attempt) => {
        const err = attempt.validateResult({
          state: "waiting",
          summary: "Cache warming",
          facts: ["warming"],
          afterSeconds: 30,
        });
        expect(err).toBeNull();
        return {
          handlerResult: { state: "converged", summary: "Validated", facts: ["ok"], actions: [] },
          runId: null,
        };
      },
    });
    completeAppTask(config, timerClaim, { summary: "Validated", facts: ["ok"] });

    // 2. Separate Tasks watching the same resource at different timestamps + long shared-prefix resources never collide
    const longPrefix = "r".repeat(240);
    setSystemTime(1_800_000_000_000);
    observeAppTaskIntent(config, {
      appAgent: "owner",
      intent: { id: "task-a", parentId: "root", outcome: "A", acceptance: ["Done"], agent: "owner" },
    });
    const claimA1 = claimObservedAppTask(config, { taskId: "task-a", appAgent: "owner", handler: "agent" });
    if (claimA1.kind !== "claimed") throw new Error(claimA1.kind);
    applyTaskChanges({
      opts: opts as any,
      descriptor: descriptor as any,
      claim: claimA1,
      changes: {
        facts: ["watch:a"],
        conditions: [
          { watch: "github-pull-request", resource: "hao1939/may-agent#660" },
          { watch: "github-pull-request", resource: `${longPrefix}-1` },
          { watch: "github-pull-request", resource: `${longPrefix}-2` },
        ],
      },
      settle: () => deferAppTask(config, claimA1, { disposition: "waiting", summary: "Watching", facts: ["watch:a"] }),
    });
    expect(config.resourceStore.readTaskConditions("task-a")).toHaveLength(3);

    setSystemTime(1_800_000_060_000);
    observeAppTaskIntent(config, {
      appAgent: "owner",
      intent: { id: "task-b", parentId: "root", outcome: "B", acceptance: ["Done"], agent: "owner" },
    });
    const claimB1 = claimObservedAppTask(config, { taskId: "task-b", appAgent: "owner", handler: "agent" });
    if (claimB1.kind !== "claimed") throw new Error(claimB1.kind);
    applyTaskChanges({
      opts: opts as any,
      descriptor: descriptor as any,
      claim: claimB1,
      changes: {
        facts: ["watch:b"],
        conditions: [{ watch: "github-pull-request", resource: "hao1939/may-agent#660" }],
      },
      settle: () => deferAppTask(config, claimB1, { disposition: "waiting", summary: "Watching", facts: ["watch:b"] }),
    });
    expect(config.resourceStore.readTaskConditions("task-b")).toHaveLength(1);

    // 3. Persist two distinct snapshots (F1 -> F2) in forward order on EventBus:
    //    task-b processes F1 then F2, redeclares, and recoverTaskConditions stays quiet (zero F1<->F2 spin);
    //    task-a (missed both live wakes) recovers only the newest snapshot F2;
    //    and a genuine later revert F3(F1) wakes once!
    opts.bus.setPersistenceSubscriber(new DbWriter(root).handler);
    const emitPrState = (timestamp: number, fingerprint: string, closed = false) => {
      const emitted = opts.bus.emit({
        type: "sample.github.pull-request.state",
        source: "app:sample:observer:github-pull-request",
        owner: "app:sample",
        timestamp,
        data: { resource: "hao1939/may-agent#660", state: closed ? "closed" : "open", closed, fingerprint },
      });
      return { ...emitted, eventId: Number(emitted[EVENT_ROW_ID]) };
    };
    const snapshot1 = emitPrState(1_800_000_070_000, "abcd".repeat(16));
    expect(trackAppTaskConditionEventForTasks(config, snapshot1, ["task-b"])).toHaveLength(1);
    const claimB1Snap = claimObservedAppTask(config, { taskId: "task-b", appAgent: "owner", handler: "agent" });
    if (claimB1Snap.kind !== "claimed") throw new Error(claimB1Snap.kind);
    deferAppTask(config, claimB1Snap, { disposition: "waiting", summary: "Saw F1", facts: ["saw-f1"] });

    const snapshot2 = emitPrState(1_800_000_080_000, "ef01".repeat(16));
    expect(trackAppTaskConditionEventForTasks(config, snapshot2, ["task-b"])).toHaveLength(1);

    setSystemTime(1_800_000_120_000);
    const claimB2 = claimObservedAppTask(config, { taskId: "task-b", appAgent: "owner", handler: "agent" });
    if (claimB2.kind !== "claimed") throw new Error(claimB2.kind);
    expect(claimB2.events).toHaveLength(1);
    expect((claimB2.events[0]!.event.data as Record<string, unknown>).fingerprint).toBe("ef01".repeat(16));
    applyTaskChanges({
      opts: opts as any,
      descriptor: descriptor as any,
      claim: claimB2,
      changes: {
        facts: ["redeclared-with-new-progress"],
        conditions: [{ watch: "github-pull-request", resource: "hao1939/may-agent#660" }],
      },
      settle: () =>
        deferAppTask(config, claimB2, {
          disposition: "waiting",
          summary: "Still waiting after CI check",
          facts: ["redeclared-with-new-progress"],
        }),
    });
    const condAfterRedeclare = config.resourceStore.readTaskConditions("task-b")[0]!;
    expect(condAfterRedeclare.metadata.generation).toBe(1);
    expect(recoverTaskConditions(opts as any, descriptor as any, config, { taskId: "task-b" })).toEqual([]);
    expect(recoverTaskConditions(opts as any, descriptor as any, config)).toEqual(["task-a"]);
    const claimA2 = claimObservedAppTask(config, { taskId: "task-a", appAgent: "owner", handler: "agent" });
    if (claimA2.kind !== "claimed") throw new Error(claimA2.kind);
    expect(claimA2.events).toHaveLength(1);
    expect((claimA2.events[0]!.event.data as Record<string, unknown>).fingerprint).toBe("ef01".repeat(16));
    deferAppTask(config, claimA2, { disposition: "waiting", summary: "Recovered latest snapshot", facts: ["recovered-a"] });
    expect(recoverTaskConditions(opts as any, descriptor as any, config)).toEqual([]);
    const siblingConditionId = config.resourceStore
      .readTaskConditions("task-a")
      .find((c) => !c.spec.subject.endsWith("#660"))!.metadata.id;
    expect(recoverTaskConditions(opts as any, descriptor as any, config, { conditionIds: [siblingConditionId] })).toEqual([]);

    emitPrState(1_800_000_130_000, "abcd".repeat(16));
    expect(recoverTaskConditions(opts as any, descriptor as any, config, { taskId: "task-b" })).toEqual(["task-b"]);
    const claimB2Revert = claimObservedAppTask(config, { taskId: "task-b", appAgent: "owner", handler: "agent" });
    if (claimB2Revert.kind !== "claimed") throw new Error(claimB2Revert.kind);
    deferAppTask(config, claimB2Revert, {
      disposition: "waiting",
      summary: "Handled genuine state revert",
      facts: ["handled-revert"],
    });
    expect(recoverTaskConditions(opts as any, descriptor as any, config, { taskId: "task-b" })).toEqual([]);

    // Source-agnostic continuous Conditions ignore later non-matching events on the same subject.
    observeAppTaskIntent(config, {
      appAgent: "owner",
      intent: { id: "task-c", parentId: "root", outcome: "C", acceptance: ["Done"], agent: "owner" },
    });
    const claimC = claimObservedAppTask(config, { taskId: "task-c", appAgent: "owner", handler: "agent" });
    if (claimC.kind !== "claimed") throw new Error(claimC.kind);
    deferAppTask(config, claimC, {
      disposition: "waiting",
      summary: "Watch ready state regardless of source",
      conditions: [
        {
          id: "watch:ready",
          type: "sample.custom.state",
          subject: "id:42",
          expected: { field: "state", equals: "ready" },
          owner: "observer:custom",
          mode: "continuous",
        },
      ],
    });
    opts.bus.emit({
      type: "sample.custom.state",
      source: "producer-a",
      owner: "app:sample",
      timestamp: 1_800_000_131_000,
      data: { id: "42", state: "ready", fingerprint: "fp-ready" },
    });
    opts.bus.emit({
      type: "sample.custom.state",
      source: "producer-b",
      owner: "app:sample",
      timestamp: 1_800_000_132_000,
      data: { id: "42", state: "other", fingerprint: "fp-other" },
    });
    expect(recoverTaskConditions(opts as any, descriptor as any, config, { taskId: "task-c" })).toEqual(["task-c"]);

    // One-shot Condition on a reopened Task ignores pre-reopen matches and still wakes on post-reopen terminal mismatch.
    observeAppTaskIntent(config, {
      appAgent: "owner",
      intent: { id: "task-d", parentId: "root", outcome: "D", acceptance: ["Done"], agent: "owner" },
    });
    const claimD1 = claimObservedAppTask(config, { taskId: "task-d", appAgent: "owner", handler: "agent" });
    if (claimD1.kind !== "claimed") throw new Error(claimD1.kind);
    completeAppTask(config, claimD1, { summary: "Initial pass", facts: ["done-1"] });
    opts.bus.emit({
      type: "sample.github.pull-request.state",
      source: "app:sample:observer:github-pull-request",
      owner: "app:sample",
      timestamp: 1_800_000_133_000,
      data: { resource: "hao1939/may-agent#999", state: "ready", closed: false, fingerprint: "fp-pre-reopen" },
    });
    setSystemTime(1_800_000_140_000);
    admitTaskInput(config, {
      appId: "sample",
      attachment: { kind: "existing", taskId: "task-d" },
      idempotencyKey: "reopen-d",
      inputContext: { id: "reopen-d", source: { kind: "human", id: "operator" }, input: { kind: "message", data: {} } },
    });
    const claimD2 = claimObservedAppTask(config, { taskId: "task-d", appAgent: "owner", handler: "agent" });
    if (claimD2.kind !== "claimed") throw new Error(claimD2.kind);
    deferAppTask(config, claimD2, {
      disposition: "waiting",
      summary: "Wait for ready after reopen",
      conditions: [
        {
          id: "watch:d-oneshot",
          type: "sample.github.pull-request.state",
          subject: "resource:hao1939/may-agent#999",
          expected: { field: "state", equals: "ready", source: "app:sample:observer:github-pull-request" },
          owner: "observer:github-pull-request",
          mode: "one-shot",
        },
      ],
    });
    opts.bus.emit({
      type: "sample.github.pull-request.state",
      source: "app:sample:observer:github-pull-request",
      owner: "app:sample",
      timestamp: 1_800_000_145_000,
      data: { resource: "hao1939/may-agent#999", state: "closed", closed: true, fingerprint: "fp-post-reopen-closed" },
    });
    expect(recoverTaskConditions(opts as any, descriptor as any, config, { taskId: "task-d" })).toEqual(["task-d"]);

    // 4. Same-ID observer replaced with a new event type updates the saved Condition spec and bypasses stale receipt!
    const ghObserverV2 = defineObserver({
      ...ghObserver,
      type: "sample.github.pull-request.v2.state",
    });
    const descriptorV2 = {
      ...descriptor,
      app: { ...descriptor.app, observers: [ghObserverV2] },
    };
    admitTaskInput(config, {
      appId: "sample",
      attachment: { kind: "existing", taskId: "task-b" },
      idempotencyKey: "reload-check",
      inputContext: { id: "reload-check", source: { kind: "human", id: "operator" }, input: { kind: "message", data: {} } },
    });
    const claimB3 = claimObservedAppTask(config, { taskId: "task-b", appAgent: "owner", handler: "agent" });
    if (claimB3.kind !== "claimed") throw new Error(claimB3.kind);
    applyTaskChanges({
      opts: opts as any,
      descriptor: descriptorV2 as any,
      claim: claimB3,
      // Intentionally reuse identical `facts: ["watch:b"]` from claimB1 to verify receipt key includes observerType!
      changes: {
        facts: ["watch:b"],
        conditions: [{ watch: "github-pull-request", resource: "hao1939/may-agent#660" }],
      },
      settle: () => deferAppTask(config, claimB3, { disposition: "waiting", summary: "Upgraded observer type", facts: ["watch:b"] }),
    });
    const condAfterReplace = config.resourceStore.readTaskConditions("task-b")[0]!;
    expect(condAfterReplace.spec.type).toBe("sample.github.pull-request.v2.state");
    expect(condAfterReplace.metadata.generation).toBe(2);
  } finally {
    setSystemTime();
    config.resourceStore.close();
    closeDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});


