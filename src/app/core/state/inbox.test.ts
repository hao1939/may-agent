import { closeDb } from "../../../lib/db/connection.js";
import { runDbMaintenancePass } from "../../../lib/db/maintenance.js";
import {
  appEventInboxSubmission, completeAppEventAdmissionPlan, createAppEventAdmissionPlan,
  getAppEventAdmissionPlan, markAppEventAdmissionCommandAdmitted,
} from "./app-event-admission-store.js";
import { DUE_DELIVERY_REVIEWS, listDeliveryReviews } from "./terminal-delivery.js";
import { Type, defineApp } from "@may-agent/sdk/app";
import { AppInboxHost } from "../inbox/app-inbox-host.js";
import { readAppConversationResource } from "./conversations.js";
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase, type SqliteDb } from "../../../lib/db.js";
import { applyDbSchema } from "../../../lib/db/schema.js";
import { stateTransaction } from "../../../lib/db/transaction.js";
import { AppTaskResourceStore } from "./app-task-resource-store.js";
import { readTaskSnapshot } from "../tasks/app-task-store.js";
import { createAppInboxItem, getAppInboxItem } from "./app-inbox-store.js";
import { claimAppInboxItem, waitAppInboxClaim } from "../../../../test/fixtures/legacy-inbox.js";
import { createConversationTopic } from "./conversations.js";
import {
  cancelAppTask,
  closeAppTask,
  reopenAppTask,
  recordAppTaskTrigger,
  claimObservedAppTask,
  completeAppTask,
  failAppTaskAttempt,
  observeAppTaskIntent,
  retryFailedAppTask,
  reportAppTaskFailure,
  readAppTaskAdmissionOutcome,
} from "../tasks/app-task-reconciler.js";
import { failTask, finishTask, openState, testAttachment } from "../../../../test/fixtures/request-task-state.js";
import { admitTaskInput, completeTaskInput } from "./inbox.js";

const roots: string[] = [];
const connections: SqliteDb[] = [];
afterEach(() => {
  setSystemTime();
  for (const db of connections.splice(0)) db.close();
  for (const root of roots.splice(0)) {
    closeDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "may-request-state-"));
  roots.push(root);
  const path = join(root, "may.db");
  const db = openDatabase(path);
  connections.push(db);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  applyDbSchema(db);
  for (const appId of ["example", "other"]) {
    AppTaskResourceStore.fromDb(db, appId).bootstrapSnapshot(
      {
        version: 1,
        project: appId,
        project_lifecycle: "active",
        root_task_id: "project",
        groups: { project: { id: "project", parent_id: null } },
        tasks: {},
      },
      "fixture",
    );
  }
  createConversationTopic(db, {
    id: "topic",
    appId: "example",
    conversationId: "chat",
    title: "Example",
    openedBy: "human",
    originMessageId: "one",
  });
  const item = createAppInboxItem(db, {
    id: "request-one",
    appId: "example",
    topicId: "topic",
    conversationId: "chat",
    conversationSequence: 1,
    source: { kind: "human", id: "one" },
    input: { kind: "example", data: {} },
  }).item;
  const config = openState(path);
  connections.push(config.resourceStore.db);
  const input = {
    appId: "example",
    attachment: testAttachment(),
    idempotencyKey: "task:request-one",
    inputContext: { id: item.id, source: item.source, input: item.input },
    inboxInputId: item.id,
  };
  return { root, db, path, config, input };
}

function advanceToRetry(config: ReturnType<typeof openState>, taskId = "work/one") {
  const retryAt = config.resourceStore.readTask(taskId)!.status.executionRetryAt!;
  expect(retryAt).toBeGreaterThan(Date.now());
  setSystemTime(new Date(retryAt));
}

function repeatFailures(config: ReturnType<typeof openState>, count: number) {
  for (let failure = 0; failure < count; failure++) {
    if (failure) advanceToRetry(config);
    expect(failTask(config).status).toBe(failure === 2 ? "exhausted" : "retrying");
    expect(config.resourceStore.readTask("work/one")?.status.executionFailures).toBe(failure + 1);
  }
}

async function worker(path: string, action: string, taskId?: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      fileURLToPath(new URL("../../../../test/fixtures/request-task-state.ts", import.meta.url)),
      path,
      action,
      ...(taskId ? [taskId] : []),
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    },
  );
  const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  return { exitCode, stderr };
}

describe("request-to-Task state operation", () => {
  it("fences direct follow-up admission and commits its Topic link atomically", () => {
    const { db, config, input } = fixture();
    expect(() =>
      admitTaskInput(config, {
        ...input,
        authorize: () => {
          throw new Error("turn stopped");
        },
      }),
    ).toThrow("turn stopped");
    expect(config.resourceStore.readTask("work/one")).toBeNull();
    expect(() => admitTaskInput(config, { ...input, inboxInputId: undefined, topicId: "missing" })).toThrow();
    expect(config.resourceStore.readTask("work/one")).toBeNull();
    admitTaskInput(config, { ...input, inboxInputId: undefined, topicId: "topic" });
    expect(
      db.prepare("SELECT app_id, task_id FROM conversation_topic_tasks WHERE topic_id = 'topic'").all(),
    ).toEqual([{ app_id: "example", task_id: "work/one" }]);
  });
  it("commits Task input, exact dependency, Topic and Conversation claim release together", () => {
    const { db, config, input } = fixture();
    admitTaskInput(config, input);
    expect(getAppInboxItem(db, input.inputContext.id)).toMatchObject({ waitingOn: { kind: "task", id: "work/one" } });
    expect(getAppInboxItem(db, input.inputContext.id)?.lease).toBeUndefined();
    expect(config.resourceStore.readTask("work/one")).not.toBeNull();
    expect(
      db.prepare("SELECT app_id, task_id FROM conversation_topic_tasks WHERE topic_id = 'topic'").all(),
    ).toEqual([{ app_id: "example", task_id: "work/one" }]);
    createAppInboxItem(db, {
      id: "next",
      appId: "example",
      conversationId: "chat",
      conversationSequence: 2,
      source: { kind: "human", id: "two" },
      input: { kind: "example", data: {} },
    });
    expect(claimAppInboxItem(db, "next", "handler-two", 60_000)).not.toBeNull();
  });

  it("creates shared work once and attaches drifted resolver input from another creator without revision", async () => {
    const { db, config, input } = fixture();
    admitTaskInput(config, input);
    const taskId = "shared/delivery";
    const app = defineApp({
      id: "example", version: 1, agent: "example-owner", inputSchema: Type.Unknown(), tasks: {},
      task: ({ input }) => ({
        kind: "create-if-absent",
        intent: {
          id: taskId, parentId: "project", outcome: String(input.data),
          acceptance: [`Accept ${input.data}`],
        },
      }),
    });
    const host = new AppInboxHost({ db, apps: [app], attachTask: (input) => admitTaskInput(config, input) });
    const save = (id: string, caller: string) => createAppInboxItem(db, {
      id, appId: "example", creator: { appId: "other", taskId: caller },
      source: { kind: "app", id: "other" }, input: { kind: "delivery", data: id },
    }).item;
    const first = save("first-delivery", "first-caller");
    await host.recoverAdmissions();
    expect(host.get(first.id)).toMatchObject({ waitingOn: { kind: "task", id: taskId } });
    const retained = config.resourceStore.readTask(taskId)!;
    expect(retained).toMatchObject({
      metadata: { generation: 1, creator: { appId: "other", taskId: "first-caller" } },
      spec: { outcome: first.id, acceptance: [`Accept ${first.id}`] },
    });

    const second = save("second-delivery", "second-caller");
    await host.recoverAdmissions();
    expect(host.get(second.id)).toMatchObject({ waitingOn: { kind: "task", id: taskId } });
    const current = config.resourceStore.readTask(taskId)!;
    expect(current.spec).toEqual(retained.spec);
    expect(current.metadata.creator).toEqual(retained.metadata.creator);
    expect(current.metadata.generation).toBe(1);
    const events = () => config.resourceStore.readTaskContext({ taskIds: [taskId] }).taskTriggers?.[taskId]?.events;
    expect(events()).toHaveLength(2);
    for (const item of [first, second]) {
      const key = `task:${item.id}`;
      expect(config.resourceStore.readTaskContext({ taskIds: [], admissionIds: [key] })
        .appTaskAdmissions?.[key]?.inputEvent).toMatchObject({
          data: { request: { id: item.id, source: item.source, input: item.input } },
        });
    }
    const replay = {
      appId: "example", creator: second.creator,
      attachment: {
        kind: "create-if-absent" as const,
        intent: { id: taskId, parentId: "missing-parent", outcome: "New resolver drift", acceptance: ["Drifted"] },
      },
      idempotencyKey: `task:${second.id}`, inboxInputId: second.id,
      inputContext: { id: second.id, source: second.source, input: second.input },
    };
    expect(admitTaskInput(config, replay)).toMatchObject({ taskId, generation: 1, changed: false });
    expect(events()).toHaveLength(2);
    expect(() => admitTaskInput(config, {
      ...replay, attachment: { kind: "desired", intent: { ...replay.attachment.intent, parentId: "project" } },
      inboxInputId: undefined, idempotencyKey: "unauthorized-revision",
    })).toThrow("Only the recorded creator");
    expect(config.resourceStore.readTask(taskId)?.spec).toEqual(retained.spec);
    expect(() => admitTaskInput(config, {
      ...replay, attachment: { kind: "existing", taskId: "absent" },
      inboxInputId: undefined, idempotencyKey: "missing-existing",
    })).toThrow("does not exist");
  });

  it.each(["create-if-absent", "desired", "existing"] as const)(
    "rejects surrounding-whitespace IDs for %s on first use, follow-up and replay",
    (kind) => {
      const { db, config, input } = fixture();
      const taskId = " shared/delivery ";
      const intent = { id: taskId, parentId: "project", outcome: "Shared work", acceptance: ["Delivered"] };
      const attachment = kind === "existing" ? { kind, taskId } : { kind, intent };
      const rejected = { ...input, attachment };
      expect(() => admitTaskInput(config, rejected)).toThrow("Task id must not have surrounding whitespace");
      expect(config.resourceStore.readTask(taskId)).toBeNull();
      expect(config.resourceStore.readTask(taskId.trim())).toBeNull();
      expect(getAppInboxItem(db, input.inboxInputId)?.waitingOn).toBeUndefined();

      // A valid trimmed sibling must not turn a malformed ID into an attachment,
      // even when the input identity already has an admission to that sibling.
      const sibling = {
        ...input, attachment: { kind: "create-if-absent" as const, intent: { ...intent, id: taskId.trim() } },
      };
      admitTaskInput(config, sibling);
      const retained = config.resourceStore.readTaskContext({ taskIds: [taskId.trim()] });
      expect(() => admitTaskInput(config, {
        ...rejected, inboxInputId: undefined, idempotencyKey: "fresh-follow-up",
      })).toThrow("Task id must not have surrounding whitespace");
      expect(() => admitTaskInput(config, rejected)).toThrow("Task id must not have surrounding whitespace");
      expect(admitTaskInput(config, sibling)).toMatchObject({ taskId: taskId.trim(), generation: 1, changed: false });
      expect(config.resourceStore.readTaskContext({ taskIds: [taskId.trim()] })).toEqual(retained);
      expect(config.resourceStore.readTask(taskId)).toBeNull();
      expect(config.resourceStore.readTaskContext({ taskIds: [], admissionIds: ["fresh-follow-up"] })
        .appTaskAdmissions?.["fresh-follow-up"]).toBeUndefined();
    },
  );

  it("replays a lost reply without duplicating input and rejects changed desired work", () => {
    const { config, input } = fixture();
    let authorized = 0;
    const authorize = () => {
      authorized++;
    };
    const first = admitTaskInput(config, { ...input, authorize });
    const revision = config.resourceStore.revision();
    expect(admitTaskInput(config, { ...input, authorize })).toMatchObject({
      taskId: first.taskId,
      generation: first.generation,
    });
    expect(authorized).toBe(2);
    expect(config.resourceStore.revision()).toBe(revision);
    expect(
      config.resourceStore.readTaskContext({ taskIds: [first.taskId] }).taskTriggers?.[first.taskId]?.events,
    ).toHaveLength(1);
    expect(() => admitTaskInput(config, { ...input, attachment: testAttachment("different") })).toThrow();
    expect(config.resourceStore.readTask("different")).toBeNull();
    const changed = testAttachment();
    if (changed.kind !== "desired") throw new Error("fixture");
    changed.intent.outcome = "Different desired work";
    expect(() => admitTaskInput(config, { ...input, attachment: changed })).toThrow("different desired work");
    expect(() =>
      admitTaskInput(config, { ...input, idempotencyKey: "try-another-key", attachment: changed }),
    ).toThrow("identity must belong");
    expect(() =>
      admitTaskInput(config, { ...input, inputContext: { ...input.inputContext, input: { kind: "changed", data: {} } } }),
    ).toThrow("does not match");
  });

  it.each([
    ["desired", false],
    ["existing", false],
    ["desired", true],
    ["existing", true],
  ] as const)("recovers a released %s admission after a crash (completed: %j)", async (kind, completed) => {
    const { db, path, config, input } = fixture();
    const desired = testAttachment();
    if (desired.kind !== "desired") throw new Error("fixture");
    if (kind === "existing") observeAppTaskIntent(config, { intent: desired.intent, appAgent: config.agent });
    expect(await worker(path, `crash-admission-${kind}`)).toEqual({ exitCode: 137, stderr: "" });
    expect(getAppInboxItem(db, input.inputContext.id)?.waitingOn).toBeUndefined();
    if (completed) finishTask(config);
    const before = config.resourceStore.readTaskContext({ taskIds: ["work/one"] });
    const legacyKey = `task:request-one:${kind}:work/one`;
    const admissions = () =>
      config.resourceStore.readTaskContext({
        taskIds: [],
        admissionIds: [legacyKey, input.idempotencyKey],
      }).appTaskAdmissions;
    const accepted = admissions()?.[legacyKey];
    expect(accepted).toBeDefined();
    const now = Date.now();
    const resumed = {
      ...input,
      now,
      attachment: kind === "existing" ? ({ kind, taskId: "work/one" } as const) : desired,
    };
    db.exec(
      "CREATE TRIGGER fail_topic BEFORE INSERT ON conversation_topic_tasks BEGIN SELECT RAISE(ABORT, 'link failure'); END",
    );
    expect(() => admitTaskInput(config, resumed)).toThrow("link failure");
    expect(admissions()?.[input.idempotencyKey]).toBeUndefined();
    expect(admissions()?.[legacyKey]).toEqual(accepted);
    expect(getAppInboxItem(db, input.inputContext.id)?.status).toBe("pending");
    db.exec("DROP TRIGGER fail_topic");
    const result = admitTaskInput(config, resumed);
    expect(result.taskId).toBe("work/one");
    expect(admissions()?.[input.idempotencyKey]).toBeUndefined();
    expect(admissions()?.[legacyKey]).toEqual(accepted);
    expect(config.resourceStore.readTaskContext({ taskIds: ["work/one"] }).taskTriggers).toEqual(before.taskTriggers);
    expect(getAppInboxItem(db, input.inputContext.id)?.waitingOn?.id).toBe("work/one");
    expect(
      db.prepare("SELECT app_id, task_id FROM conversation_topic_tasks WHERE topic_id = 'topic'").all(),
    ).toEqual([{ app_id: "example", task_id: "work/one" }]);
    expect(Boolean(readAppTaskAdmissionOutcome(config, "work/one", legacyKey))).toBe(completed);
    const revision = config.resourceStore.revision();
    admitTaskInput(config, resumed);
    expect(config.resourceStore.revision()).toBe(revision);
  });

  it("rejects changed desired work but can recover its prior admission as an existing Task", () => {
    const { db, config, input } = fixture();
    const legacyKey = "task:request-one:desired:work/one";
    admitTaskInput(config, { ...input, inboxInputId: undefined, idempotencyKey: legacyKey });
    const before = config.resourceStore.readTaskContext({ taskIds: ["work/one"] }).taskTriggers;
    const changed = testAttachment();
    if (changed.kind !== "desired") throw new Error("fixture");
    changed.intent.outcome = "Different work";
    expect(() => admitTaskInput(config, { ...input, attachment: changed })).toThrow("different desired work");
    expect(getAppInboxItem(db, input.inputContext.id)?.waitingOn).toBeUndefined();
    expect(getAppInboxItem(db, input.inputContext.id)?.status).toBe("pending");
    admitTaskInput(config, { ...input, attachment: { kind: "existing", taskId: "work/one" } });
    expect(config.resourceStore.readTaskContext({ taskIds: ["work/one"] }).taskTriggers).toEqual(before);
    expect(getAppInboxItem(db, input.inputContext.id)?.waitingOn?.id).toBe("work/one");
  });

  it("rolls back admission, wait, and cached state when Topic linking fails", () => {
    const { db, config, input } = fixture();
    readTaskSnapshot(config);
    db.exec(
      "CREATE TRIGGER fail_topic BEFORE INSERT ON conversation_topic_tasks BEGIN SELECT RAISE(ABORT, 'link failure'); END",
    );
    expect(() => admitTaskInput(config, input)).toThrow("link failure");
    expect(getAppInboxItem(db, input.inputContext.id)?.status).toBe("pending");
    expect(config.resourceStore.readTask("work/one")).toBeNull();
    expect(
      config.resourceStore.readTaskContext({ taskIds: [], admissionIds: [input.idempotencyKey] }).appTaskAdmissions?.[
        input.idempotencyKey
      ],
    ).toBeUndefined();
    db.exec("DROP TRIGGER fail_topic");
    admitTaskInput(config, { ...input, attachment: testAttachment("recomputed") });
    expect(readTaskSnapshot(config).resources?.["work/one"]).toBeUndefined();
    expect(readTaskSnapshot(config).resources?.recomputed).toBeDefined();
  });

  it("does not satisfy a new input with an earlier answer from the same Task", () => {
    const { db, config, input } = fixture();
    admitTaskInput(config, { ...input, inboxInputId: undefined, idempotencyKey: "earlier-request" });
    finishTask(config);
    admitTaskInput(config, input);
    expect(getAppInboxItem(db, input.inputContext.id)?.availableAt).toBeUndefined();
    expect(getAppInboxItem(db, input.inputContext.id)?.taskAdmissionKey).toBe(input.idempotencyKey);
    expect(
      db.prepare("SELECT app_id, task_id FROM conversation_topic_tasks WHERE topic_id = 'topic'").all(),
    ).toEqual([{ app_id: "example", task_id: "work/one" }]);
  });

  it("does not treat an older receipt as completion of a changed generation", () => {
    const { db, config, input } = fixture();
    admitTaskInput(config, { ...input, inboxInputId: undefined, idempotencyKey: "earlier-request" });
    finishTask(config);
    const changed = testAttachment();
    if (changed.kind !== "desired") throw new Error("fixture");
    changed.intent.outcome = "New generation";
    admitTaskInput(config, { ...input, attachment: changed });
    expect(config.resourceStore.readTask("work/one")?.metadata.generation).toBe(2);
    expect(getAppInboxItem(db, input.inputContext.id)?.availableAt).toBeUndefined();
  });

  it("persists an exact answer across processes without an EventBus", async () => {
    const { db, path, config, input } = fixture();
    admitTaskInput(config, input);
    createAppInboxItem(db, {
      id: "other-request",
      appId: "other",
      source: { kind: "system", id: "test" },
      input: input.inputContext.input,
    });
    const other = claimAppInboxItem(db, "other-request", "other-handler", 60_000)!;
    waitAppInboxClaim(db, other, { kind: "task", id: "work/one" });
    expect(await worker(path, "complete")).toEqual({ exitCode: 0, stderr: "" });
    expect(readAppTaskAdmissionOutcome(config, "work/one", input.idempotencyKey) || config.resourceStore.isCancelled("work/one")).toBeTruthy();
    expect(getAppInboxItem(db, "other-request")?.availableAt).toBeUndefined();
  });

  it.each(["report", "cancel"])("preserves input and owner control after %s without a notification", (operation) => {
    const { db, config, input } = fixture();
    admitTaskInput(config, input);
    if (operation === "report") {
      const claim = claimObservedAppTask(config, {
        taskId: "work/one",
        appAgent: "example-owner",
        handler: "agent:example-owner",
      });
      if (claim.kind !== "claimed") throw new Error("expected claim");
      reportAppTaskFailure(config, claim, { summary: "Source is offline", facts: ["fixture:source-offline"] });
      expect(config.resourceStore.readAttempt(claim.attemptId)?.acceptedResult).toMatchObject({
        state: "incomplete",
        summary: "Source is offline",
        facts: ["fixture:source-offline"],
      });
      expect(config.resourceStore.isCancelled(claim.taskId)).toBe(false);
      expect(readAppTaskAdmissionOutcome(config, claim.taskId, input.idempotencyKey)).toBeNull();
      expect(getAppInboxItem(db, input.inputContext.id)?.availableAt).toBeUndefined();
      advanceToRetry(config);
      finishTask(config);
    } else {
      const current = config.resourceStore.readTask("work/one")!;
      cancelAppTask(config, {
        appId: "example",
        taskId: "work/one",
        expectedGeneration: current.metadata.generation,
        expectedResourceVersion: current.metadata.resourceVersion,
        reason: "Owner withdrew the assignment",
      });
    }
    expect(readAppTaskAdmissionOutcome(config, "work/one", input.idempotencyKey) || config.resourceStore.isCancelled("work/one")).toBeTruthy();
  });

  it.each(["complete", "close"])("Task %s survives an unavailable input projection", (decision) => {
    const { db, config, input } = fixture();
    admitTaskInput(config, input);
    const item = getAppInboxItem(db, input.inputContext.id)!;
    db.exec("CREATE TRIGGER fail_projection BEFORE UPDATE ON app_inbox_items BEGIN SELECT RAISE(ABORT, 'projection failure'); END");
    if (decision === "complete") finishTask(config);
    else {
      const task = config.resourceStore.readTask("work/one")!;
      cancelAppTask(config, { appId: "example", taskId: "work/one", expectedGeneration: task.metadata.generation,
        expectedResourceVersion: task.metadata.resourceVersion, decision: "app-policy", reason: "Owner withdrew this input" });
    }
    const result = { summary: decision === "complete" ? "Verified" : "Closed by owner" };
    expect(() => completeTaskInput(db, item, result, Date.now())).toThrow("projection failure");
    expect(getAppInboxItem(db, input.inputContext.id)?.status).toBe("handling");
    expect(readAppTaskAdmissionOutcome(config, "work/one", input.idempotencyKey) || config.resourceStore.isCancelled("work/one")).toBeTruthy();
    db.exec("DROP TRIGGER fail_projection");
    expect(completeTaskInput(db, item, result, Date.now())).toBe(true);
    expect(getAppInboxItem(db, input.inputContext.id)?.result).toEqual(result);
  });

  it("preserves retry pacing and unfinished input across processes within the default allowance", async () => {
    setSystemTime(new Date());
    const { db, path, config, input } = fixture();
    admitTaskInput(config, input);
    createAppInboxItem(db, {
      id: "other-request",
      appId: "other",
      source: { kind: "system", id: "test" },
      input: input.inputContext.input,
    });
    const other = claimAppInboxItem(db, "other-request", "other-handler", 60_000)!;
    waitAppInboxClaim(db, other, { kind: "task", id: "work/one" });
    repeatFailures(config, 2);
    const deadline = config.resourceStore.readTask("work/one")!.status.executionRetryAt!;
    // A fresh process observes the saved deadline, with no EventBus or in-memory timer.
    expect(await worker(path, "expect-backoff")).toEqual({ exitCode: 0, stderr: "" });
    const restarted = openState(path);
    connections.push(restarted.resourceStore.db);
    expect(restarted.resourceStore.readTask("work/one")?.status).toMatchObject({
      phase: "pending",
      executionFailures: 2,
      executionRetryAt: deadline,
    });
    expect(getAppInboxItem(db, input.inputContext.id)?.availableAt).toBeUndefined();
    const tree = restarted.resourceStore.readTaskContext({ taskIds: ["work/one"] });
    expect(Object.values(tree.attempts ?? {})).toHaveLength(2);
    expect(tree.taskTriggers?.["work/one"]?.events).toHaveLength(1);
    advanceToRetry(restarted);
    finishTask(restarted);
    expect(readAppTaskAdmissionOutcome(config, "work/one", input.idempotencyKey) || config.resourceStore.isCancelled("work/one")).toBeTruthy();
    expect(getAppInboxItem(db, "other-request")?.availableAt).toBeUndefined();
    expect(restarted.resourceStore.isCancelled("work/one")).toBe(false);
    expect(readAppTaskAdmissionOutcome(restarted, "work/one", input.idempotencyKey)?.summary).toBe("Verified");
  });

  it("a newly attached human input permits progress without erasing prior failure cost", () => {
    const { db, config, input } = fixture();
    admitTaskInput(config, { ...input, inboxInputId: undefined, idempotencyKey: "earlier-request" });
    repeatFailures(config, 3);
    admitTaskInput(config, { ...input, attachment: { kind: "existing", taskId: "work/one" } });
    expect(getAppInboxItem(db, input.inputContext.id)?.availableAt).toBeUndefined();
    expect(config.resourceStore.readTask("work/one")?.status.executionFailures).toBe(3);
    expect(
      config.resourceStore.readTaskContext({ taskIds: ["work/one"] }).taskTriggers?.["work/one"]?.events,
    ).toHaveLength(2);
    finishTask(config);
    expect(readAppTaskAdmissionOutcome(config, "work/one", input.idempotencyKey) || config.resourceStore.isCancelled("work/one")).toBeTruthy();
    expect(config.resourceStore.isCancelled("work/one")).toBe(false);
  });

  it.each(["retry", "revise"])("waits for an exact answer after an authorized %s", (operation) => {
    const { db, config, input } = fixture();
    admitTaskInput(config, { ...input, inboxInputId: undefined, idempotencyKey: "earlier-request" });
    repeatFailures(config, 3);
    const task = config.resourceStore.readTask("work/one")!;
    if (operation === "retry") {
      retryFailedAppTask(config, {
        appId: "example",
        taskId: "work/one",
        expectedGeneration: task.metadata.generation,
        expectedResourceVersion: task.metadata.resourceVersion,
      });
    } else {
      const attachment = testAttachment();
      if (attachment.kind !== "desired") throw new Error("fixture");
      observeAppTaskIntent(config, {
        appAgent: config.agent,
        intent: { ...attachment.intent, outcome: "Finish the revised example" },
      });
    }
    admitTaskInput(config, { ...input, attachment: { kind: "existing", taskId: "work/one" } });
    expect(getAppInboxItem(db, input.inputContext.id)?.availableAt).toBeUndefined();
    finishTask(config);
    expect(readAppTaskAdmissionOutcome(config, "work/one", input.idempotencyKey) || config.resourceStore.isCancelled("work/one")).toBeTruthy();
  });

  it("rolls back failure facts and pacing together when retry persistence fails", () => {
    const { db, config, input } = fixture();
    admitTaskInput(config, input);
    repeatFailures(config, 2);
    advanceToRetry(config);
    const claim = claimObservedAppTask(config, {
      taskId: "work/one",
      appAgent: "example-owner",
      handler: "agent:example-owner",
    });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    const before = readTaskSnapshot(config);
    db.exec(
      "CREATE TRIGGER fail_retry BEFORE UPDATE OF resource_json ON app_tasks WHEN NEW.app_id = 'example' AND NEW.task_id = 'work/one' AND json_extract(NEW.resource_json, '$.status.executionFailures') = 3 BEGIN SELECT RAISE(ABORT, 'retry write failure'); END",
    );
    expect(() => failAppTaskAttempt(config, claim, "Fixture execution failure")).toThrow("retry write failure");
    expect(readTaskSnapshot(config)).toEqual(before);
    expect(getAppInboxItem(db, input.inputContext.id)?.availableAt).toBeUndefined();
    db.exec("DROP TRIGGER fail_retry");
    expect(failAppTaskAttempt(config, claim, "Fixture execution failure").status).toBe("exhausted");
    expect(config.resourceStore.readTask("work/one")?.status.executionFailures).toBe(3);
    expect(config.resourceStore.readAttempt(claim.attemptId)?.state).toBe("failed");
    expect(getAppInboxItem(db, input.inputContext.id)?.availableAt).toBeUndefined();
    const exhausted = config.resourceStore.readTask("work/one")!;
    retryFailedAppTask(config, { appId: "example", taskId: "work/one",
      expectedGeneration: exhausted.metadata.generation, expectedResourceVersion: exhausted.metadata.resourceVersion });
    finishTask(config);
    expect(readAppTaskAdmissionOutcome(config, "work/one", input.idempotencyKey) || config.resourceStore.isCancelled("work/one")).toBeTruthy();
  });

  it("does not return an old attention result while new attached input is pending", () => {
    const { db, config, input } = fixture();
    admitTaskInput(config, { ...input, inboxInputId: undefined, idempotencyKey: "earlier-request" });
    const claim = claimObservedAppTask(config, {
      taskId: "work/one",
      appAgent: "example-owner",
      handler: "agent:example-owner",
    });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    failAppTaskAttempt(config, claim, "Old blocker", { facts: [], reason: "fixture" });
    admitTaskInput(config, { ...input, attachment: { kind: "existing", taskId: "work/one" } });
    expect(getAppInboxItem(db, input.inputContext.id)?.availableAt).toBeUndefined();
    finishTask(config);
    expect(readAppTaskAdmissionOutcome(config, "work/one", input.idempotencyKey) || config.resourceStore.isCancelled("work/one")).toBeTruthy();
  });

  it("admits only one binding from competing processes using the same saved input", async () => {
    const { db, path, config, input } = fixture();
    const results = await Promise.all([worker(path, "attach", "left"), worker(path, "attach", "right")]);
    expect(results.filter((result) => result.exitCode === 0)).toHaveLength(1);
    const taskId = getAppInboxItem(db, input.inputContext.id)?.waitingOn?.id;
    expect(["left", "right"]).toContain(taskId);
    expect(
      [config.resourceStore.readTask("left"), config.resourceStore.readTask("right")].filter(Boolean),
    ).toHaveLength(1);
  });

  it.each(["crash-before", "crash-after"])("recovers %s commit without partially accepted work", async (action) => {
    const { db, path, config, input } = fixture();
    const result = await worker(path, action);
    expect(result.exitCode).toBe(137);
    expect(result.stderr).toBe("");
    if (action === "crash-before") {
      expect(config.resourceStore.readTask("work/one")).toBeNull();
      expect(getAppInboxItem(db, input.inputContext.id)?.waitingOn).toBeUndefined();
      expect(
        db.prepare("SELECT app_id, task_id FROM conversation_topic_tasks WHERE topic_id = 'topic'").all(),
      ).toHaveLength(0);
    } else {
      expect(getAppInboxItem(db, input.inputContext.id)?.waitingOn?.id).toBe("work/one");
      expect(
        db.prepare("SELECT app_id, task_id FROM conversation_topic_tasks WHERE topic_id = 'topic'").all(),
      ).toHaveLength(1);
    }
    admitTaskInput(config, input);
    finishTask(config);
    expect(readAppTaskAdmissionOutcome(config, "work/one", input.idempotencyKey) || config.resourceStore.isCancelled("work/one")).toBeTruthy();
  });

  it("rolls back nested state writes even when their caller handles the failure", () => {
    const { db, config, input } = fixture();
    stateTransaction(config.resourceStore.db, () => {
      try {
        stateTransaction(config.resourceStore.db, () => {
          admitTaskInput(config, input);
          throw new Error("reject nested operation");
        });
      } catch {
        /* outer operation can continue; nested writes are gone */
      }
    });
    expect(config.resourceStore.readTask("work/one")).toBeNull();
    expect(getAppInboxItem(db, input.inputContext.id)?.waitingOn).toBeUndefined();
  });
});

it("runs Task-only input with no conversational frontend and keeps retained Conversation state readable", async () => {
  const { db, config } = fixture();
  const app = defineApp({
    id: "example", version: 1, agent: "example-owner",
    inputSchema: Type.Object({ kind: Type.Literal("example"), data: Type.Object({}) }),
    tasks: {}, task: () => testAttachment("work/without-chat"),
  });
  const host = new AppInboxHost({
    db, apps: [app],
    attachTask: (input) => admitTaskInput(config, input),
    readDependency: async ({ dependency }) => ({ ...dependency, status: "done", summary: "Verified", facts: ["fixture:checked"] }),
  });
  const before = readAppConversationResource(db, "example", "chat");
  host.admit({ id: "no-chat", appId: app.id, source: { kind: "system", id: "scheduler" }, input: { kind: "example", data: {} } });
  await host.recoverTaskResults();
  expect(config.resourceStore.readTask("work/without-chat")?.metadata.generation).toBe(1);
  finishTask(config, "work/without-chat");
  await host.recoverTaskResults();
  expect(host.get("no-chat")).toMatchObject({ status: "done", result: { summary: "Verified" } });
  expect(readAppConversationResource(db, "example", "chat")).toEqual(before);
});

it("routes an exact App-only revision through the installed mapper and gives stale input one readable result", async () => {
  const { db, config } = fixture();
  const taskId = "goal/existing";
  observeAppTaskIntent(config, {
    appAgent: "example-owner",
    intent: {
      id: taskId,
      parentId: "project",
      outcome: "Original requirements",
      acceptance: ["Original acceptance"],
    },
  });
  const originalClaim = claimObservedAppTask(config, {
    taskId,
    appAgent: "example-owner",
    handler: "agent:example-owner",
  });
  if (originalClaim.kind !== "claimed") throw new Error("expected original claim");
  completeAppTask(config, originalClaim, { summary: "Original evidence", facts: ["fixture:accepted"] });
  const acceptedAttempt = config.resourceStore.readAttempt(originalClaim.attemptId);
  const notifications: Array<{ id: string; status: string; summary: string }> = [];
  const conversationUpdates: string[] = [];
  let mappings = 0;
  const mappedInputIds: string[] = [];
  const app = defineApp({
    id: "example",
    version: 1,
    agent: "example-owner",
    inputSchema: Type.Unknown(),
    tasks: {},
    task: ({ id, input }) => {
      mappings++;
      mappedInputIds.push(id);
      const data = input.data as { taskId?: string; expectedGeneration?: number; outcome?: string };
      return {
        kind: "desired" as const,
        expectedGeneration: data.expectedGeneration,
        intent: {
          id: data.taskId ?? "goal/new",
          parentId: "wrong-parent",
          outcome: data.outcome ?? "Revised requirements",
          acceptance: ["Revised acceptance"],
        },
      };
    },
  });
  const host = new AppInboxHost({
    db,
    apps: [app],
    attachTask: (input) => admitTaskInput(config, input),
    onRequestUpdated: (item, result, status) => { if (item.id !== "request-one") notifications.push({ id: item.id, status, summary: result.summary }); return true; },
    onConversationChanged: (_, conversationId) => conversationUpdates.push(conversationId),
  });
  const revisionInput = {
    kind: "revision",
    data: { taskId, expectedGeneration: 1, outcome: "Corrected requirements" },
  };
  expect(
    host.admit({
      id: "revision-ok",
      appId: "example",
      source: { kind: "system", id: "supervisor" },
      input: revisionInput,
    }).item,
  ).toMatchObject({ status: "handling", waitingOn: { kind: "task", id: taskId } });
  const revised = config.resourceStore.readTask(taskId)!;
  expect(revised).toMatchObject({
    metadata: { generation: 2, creator: { appId: "example" } },
    spec: { parentId: "project", outcome: "Corrected requirements" },
  });
  expect(config.resourceStore.readAttempt(originalClaim.attemptId)).toEqual(acceptedAttempt);
  const mappingsAfterRevision = mappings;
  expect(
    host.admit({
      id: "revision-ok",
      appId: "example",
      source: { kind: "system", id: "supervisor" },
      input: revisionInput,
    }),
  ).toMatchObject({ created: false, item: { status: "handling" } });
  expect(mappings).toBe(mappingsAfterRevision);
  expect(config.resourceStore.readTask(taskId)?.metadata.generation).toBe(2);

  // A replay of the already linked exact admission remains idempotent even
  // though expectedGeneration is now stale; changed desired work is rejected.
  const saved = host.get("revision-ok")!;
  const attachment = app.task!({ id: saved.id, source: saved.source, input: saved.input });
  if (attachment.kind !== "desired") throw new Error("expected revision attachment");
  expect(
    admitTaskInput(config, {
      appId: "example",
      creator: { appId: "example" },
      creatorRevision: true,
      attachment,
      inputContext: { id: saved.id, source: saved.source, input: saved.input },
      inboxInputId: saved.id,
      idempotencyKey: "task:revision-ok",
    }),
  ).toMatchObject({ taskId, generation: 2, changed: false });
  expect(() =>
    admitTaskInput(config, {
      appId: "example",
      creator: { appId: "example" },
      creatorRevision: true,
      attachment: {
        ...attachment,
        intent: { ...attachment.intent, outcome: "Different replay" },
      },
      inputContext: { id: saved.id, source: saved.source, input: saved.input },
      inboxInputId: saved.id,
      idempotencyKey: "task:revision-ok",
    }),
  ).toThrow("different desired work");

  const stale = host.admit({
    id: "revision-stale",
    appId: "example",
    source: { kind: "app", id: "supervisor" },
    conversationId: "owner-chat",
    conversationSequence: 9,
    input: revisionInput,
  }).item;
  expect(stale).toMatchObject({
    status: "done",
    handling: { phase: "failed", reason: expect.stringContaining("current generation 2") },
    result: { response: expect.stringContaining("current expectedGeneration") },
  });
  expect(notifications).toEqual([
    { id: "revision-stale", status: "done", summary: expect.stringContaining("was not applied") },
  ]);
  expect(conversationUpdates).toEqual(["owner-chat"]);
  expect(mappedInputIds.filter((id) => id === "revision-stale")).toHaveLength(1);
  await host.recoverAdmissions();
  await host.recoverAdmissions();
  expect(mappedInputIds.filter((id) => id === "revision-stale")).toHaveLength(1);
  expect(notifications).toHaveLength(1);
  expect(
    host.admit({
      id: "revision-stale",
      appId: "example",
      source: { kind: "app", id: "supervisor" },
      conversationId: "owner-chat",
      conversationSequence: 9,
      input: revisionInput,
    }).created,
  ).toBe(false);
  expect(notifications).toHaveLength(1);
  expect(conversationUpdates).toHaveLength(1);

  const beforeAttach = config.resourceStore.readTask(taskId)!.metadata.generation;
  const mappingsBeforeAttach = mappings;
  host.admit({
    id: "ordinary-attach",
    appId: "example",
    targetTaskId: taskId,
    source: { kind: "human", id: "operator" },
    input: { kind: "revision", data: { taskId, expectedGeneration: 999, outcome: "Must not revise" } },
  });
  expect(mappings).toBe(mappingsBeforeAttach);
  expect(config.resourceStore.readTask(taskId)?.metadata.generation).toBe(beforeAttach);
});

it("rejects missing, closed, foreign, and task-bound App-mapper revision authority", async () => {
  const { db, config } = fixture();
  const seed = (id: string, creator?: { appId: string; taskId?: string }) =>
    observeAppTaskIntent(config, {
      appAgent: "example-owner",
      creator,
      intent: { id, parentId: "project", outcome: id, acceptance: ["Remain fenced"] },
    });
  seed("foreign", { appId: "other" });
  seed("self", { appId: "example", taskId: "self" });
  seed("task-bound", { appId: "example", taskId: "caller" });
  seed("closed");
  const closed = config.resourceStore.readTask("closed")!;
  cancelAppTask(config, {
    appId: "example",
    taskId: "closed",
    expectedGeneration: closed.metadata.generation,
    expectedResourceVersion: closed.metadata.resourceVersion,
    reason: "Closed fixture",
  });
  const app = defineApp({
    id: "example",
    version: 1,
    agent: "example-owner",
    inputSchema: Type.Unknown(),
    tasks: {},
    task: ({ input }) => {
      const data = input.data as { taskId: string };
      return {
        kind: "desired" as const,
        expectedGeneration: 1,
        intent: { id: data.taskId, parentId: "project", outcome: "Changed", acceptance: ["Changed"] },
      };
    },
  });
  const host = new AppInboxHost({ db, apps: [app], attachTask: (input) => admitTaskInput(config, input) });
  for (const [id, expected] of [
    ["missing", "does not exist"],
    ["closed", "closed Task"],
    ["foreign", "exact App-only creator"],
    ["self", "exact App-only creator"],
    ["task-bound", "exact App-only creator"],
  ] as const) {
    const item = host.admit({
      id: `reject-${id}`,
      appId: "example",
      source: { kind: "system", id: "supervisor" },
      input: { kind: "revision", data: { taskId: id } },
    }).item;
    expect(item).toMatchObject({ status: "done", result: { summary: expect.stringContaining(expected) } });
  }

  // A delegated input retains its task-bound provenance and cannot masquerade
  // as App-only merely because the mapper asks for an App-owned target.
  seed("app-owned");
  createAppInboxItem(db, {
    id: "delegated-masquerade",
    appId: "example",
    creator: { appId: "example", taskId: "caller" },
    source: { kind: "app", id: "example" },
    input: { kind: "revision", data: { taskId: "app-owned" } },
  });
  await host.recoverAdmissions();
  expect(host.get("delegated-masquerade")).toMatchObject({
    status: "done",
    result: { summary: expect.stringContaining("trusted App-only creator authority") },
  });
});

it("rejects closed-target input once, retries only feedback across restart, and explicitly reopens the same Task", async () => {
  const { db, path, config, input } = fixture();
  db.prepare("INSERT INTO events(event_type, timestamp, data) VALUES (?, ?, ?)").run("sample.original", Date.now(), "{}");
  const originalEventId = Number(db.prepare("SELECT MAX(id) AS id FROM events").get()!.id);
  db.prepare("UPDATE app_inbox_items SET origin_event_id = ? WHERE id = ?").run(originalEventId, input.inputContext.id);
  admitTaskInput(config, input);
  finishTask(config);
  const acceptedTask = config.resourceStore.readTask("work/one")!;
  const accepted = config.resourceStore.readAttempt(acceptedTask.status.observedAttemptId!)!;
  const close = { appId: "example", taskId: "work/one", expectedGeneration: acceptedTask.metadata.generation,
    expectedResourceVersion: acceptedTask.metadata.resourceVersion, afterResult: accepted.metadata.id,
    reason: "Finite work complete", controlKey: "close-one" };
  const { closure } = closeAppTask(config, close);
  let now = Date.now();
  let attachmentCalls = 0;
  let feedbackCalls = 0;
  let deliver = false;
  const apps = [defineApp({ id: "example", version: 1, agent: "example-owner", inputSchema: Type.Unknown(),
    tasks: {}, task: () => testAttachment() })];
  const makeHost = (state = config) => new AppInboxHost({ db, apps, now: () => now,
    attachTask: (request) => { attachmentCalls++; return admitTaskInput(state, request); },
    onRequestUpdated: () => { feedbackCalls++; return deliver; },
  });
  let host = makeHost();
  const rejected = host.admit({ id: "late", appId: "example", targetTaskId: "work/one",
    source: { kind: "system", id: "operator" }, input: { kind: "example", data: { message: "Continue this work" } } }).item;
  expect(rejected).toMatchObject({ status: "done", handling: { phase: "failed" },
    result: { result: { disposition: "admission-rejected" }, response: expect.stringContaining("task.reopen") } });
  expect(rejected.waitingOn).toBeUndefined();
  await host.recoverAdmissions();
  expect(attachmentCalls).toBe(1);
  expect(feedbackCalls).toBe(1);
  host.close();
  const reopenedState = openState(path);
  connections.push(reopenedState.resourceStore.db);
  host = makeHost(reopenedState);
  now = rejected.reviewAt!;
  deliver = true;
  await host.recoverAdmissions();
  expect(feedbackCalls).toBe(2);
  expect(attachmentCalls).toBe(1);
  expect(host.get("late")?.recovery?.["input-admission"].reportedAt).toBe(now);
  now += 7_200_000;
  await host.recoverAdmissions();
  expect(feedbackCalls).toBe(2);
  expect(config.resourceStore.readCancellation("work/one")).toEqual(closure);

  const control = { appId: "example", taskId: "work/one", expectedGeneration: closure.generation,
    expectedResourceVersion: closure.resourceVersion, reason: "User requested a revised measurement", controlKey: "reopen-one" };
  expect(() => reopenAppTask(reopenedState, { ...control, expectedResourceVersion: closure.resourceVersion - 1 })).toThrow("version changed");
  const result = reopenAppTask(reopenedState, control);
  expect(result.generation).toBe(closure.generation + 1);
  expect(reopenAppTask(config, control)).toEqual(result);
  expect(config.resourceStore.isCancelled("work/one")).toBe(false);
  expect(config.resourceStore.readPastCancellation("work/one", closure.generation, closure.resourceVersion)).toEqual(closure);
  expect(closeAppTask(config, close)).toEqual({ closure, applied: false });
  expect(config.resourceStore.isCancelled("work/one")).toBe(false);
  expect(config.resourceStore.readAttempt(accepted.metadata.id)).toEqual(accepted);
  expect(config.resourceStore.readTask("work/one")?.status.observedAttemptId).toBeUndefined();
  expect(readAppTaskAdmissionOutcome(config, "work/one", input.idempotencyKey)?.attemptId).toBe(accepted.metadata.id);
  expect(host.get("late")?.status).toBe("done");
  // A released Host could lose the inbox link after accepting work. Reopening
  // fences unadmitted old events, but must preserve this exact accepted admission.
  db.prepare("UPDATE app_inbox_items SET status = 'pending', waiting_on_kind = NULL, waiting_on_id = NULL, task_admission_key = NULL WHERE id = ?")
    .run(input.inputContext.id);
  await host.recoverAdmissions();
  expect(host.get(input.inputContext.id)?.waitingOn).toEqual({ kind: "task", id: "work/one" });
  expect(host.get(input.inputContext.id)?.handling?.phase).not.toBe("failed");
  const fresh = host.admit({ id: "fresh", appId: "example", targetTaskId: "work/one",
    source: { kind: "human", id: "user" }, input: { kind: "example", data: {} } }).item;
  expect(fresh.waitingOn).toEqual({ kind: "task", id: "work/one" });
  expect(readAppTaskAdmissionOutcome(config, "work/one", "task:fresh")).toBeNull();
  finishTask(reopenedState);
  expect(readAppTaskAdmissionOutcome(config, "work/one", "task:fresh")?.generation).toBe(result.generation);
  const latest = config.resourceStore.readTask("work/one")!;
  const secondClose = closeAppTask(config, { ...close, controlKey: "close-two", expectedGeneration: latest.metadata.generation,
    expectedResourceVersion: latest.metadata.resourceVersion, afterResult: latest.status.observedAttemptId! });
  const second = reopenAppTask(config, { ...control, controlKey: "reopen-two", expectedGeneration: secondClose.closure.generation,
    expectedResourceVersion: secondClose.closure.resourceVersion });
  expect(reopenAppTask(config, control)).toEqual(result);
  expect(config.resourceStore.readTask("work/one")?.metadata.generation).toBe(second.generation);
  expect(config.resourceStore.readPastCancellation("work/one", closure.generation, closure.resourceVersion)).toEqual(closure);
  expect(closeAppTask(config, close)).toEqual({ closure, applied: false });
  expect(config.resourceStore.isCancelled("work/one")).toBe(false);
});

it("reopening fences interrupted attempts and pre-reopen events while preserving historical cancellation", () => {
  const { db, config, input } = fixture();
  admitTaskInput(config, input);
  const claim = claimObservedAppTask(config, { taskId: "work/one", appAgent: "example-owner", handler: "agent" });
  if (claim.kind !== "claimed") throw new Error("Expected claim");
  const current = config.resourceStore.readTask(claim.taskId)!;
  const { cancellation } = cancelAppTask(config, { appId: "example", taskId: claim.taskId,
    expectedGeneration: current.metadata.generation, expectedResourceVersion: current.metadata.resourceVersion, reason: "Stop" });
  db.prepare("INSERT INTO events(event_type, timestamp, data) VALUES (?, ?, ?)").run("sample.late", Date.now(), "{}");
  const eventId = Number(db.prepare("SELECT MAX(id) AS id FROM events").get()!.id);
  reopenAppTask(config, { appId: "example", taskId: claim.taskId, expectedGeneration: cancellation.generation,
    expectedResourceVersion: cancellation.resourceVersion, reason: "User resumed", controlKey: "resume" });
  expect(config.resourceStore.readAdmissionCancellation(claim.taskId, input.idempotencyKey)).toEqual(cancellation);
  expect(completeAppTask(config, claim, { summary: "Obsolete result", facts: [] }).status).toBe("stale");
  expect(recordAppTaskTrigger(config, claim.taskId, { type: "sample.late", eventId }).kind).toBe("duplicate");
  const before = config.resourceStore.readTask(claim.taskId)!;
  expect(observeAppTaskIntent(config, { appAgent: "example-owner", intent: { id: claim.taskId, ...before.spec, outcome: "Obsolete desired work" },
    trigger: { type: "sample.late", eventId } })).toMatchObject({ changed: false });
  expect(config.resourceStore.readTask(claim.taskId)).toEqual(before);
  expect(recordAppTaskTrigger(config, claim.taskId, { type: "sample.fresh", eventId: eventId + 1 }).kind).toBe("recorded");
  // Revising the reopened Task must not erase the fence against older facts.
  observeAppTaskIntent(config, {
    appAgent: "example-owner",
    intent: { id: claim.taskId, ...before.spec, outcome: "Measure the revised requirement" },
    trigger: { type: "sample.revised", eventId: eventId + 2 },
  });
  const revised = config.resourceStore.readTask(claim.taskId)!;
  expect(recordAppTaskTrigger(config, claim.taskId, { type: "sample.delayed", eventId }).kind).toBe("duplicate");
  expect(observeAppTaskIntent(config, {
    appAgent: "example-owner",
    intent: { id: claim.taskId, ...before.spec, outcome: "Obsolete desired work" },
    trigger: { type: "sample.delayed", eventId },
  })).toMatchObject({ changed: false });
  expect(config.resourceStore.readTask(claim.taskId)).toEqual(revised);
  const late = createAppInboxItem(db, { id: "old-input", appId: "example", targetTaskId: claim.taskId,
    source: { kind: "system", id: "observer" }, originEventId: eventId, input: { kind: "example", data: {} } }).item;
  expect(() => admitTaskInput(config, { appId: "example", attachment: { kind: "existing", taskId: claim.taskId },
    idempotencyKey: `task:${late.id}`, inboxInputId: late.id, inputContext: { id: late.id, input: late.input, source: late.source } }))
    .toThrow("predates Task reopening");
});

it("retains exact Task generation across deferred admission and restart without trusting domain context", async () => {
  const { db, path, config, input } = fixture();
  admitTaskInput(config, input);
  const app = defineApp({
    id: "example", version: 1, agent: "example-owner", inputSchema: Type.Unknown(), tasks: {},
    task: () => { throw new Error("An exact target must bypass App mapping"); },
  });
  const submission = {
    id: "fenced-feedback", appId: app.id, targetTaskId: "work/one", targetTaskGeneration: 1,
    source: { kind: "human" as const, id: "operator" },
    // The domain field cannot weaken the saved Host fence.
    input: { kind: "feedback", data: { context: { expectedGeneration: 2 } } },
  };
  const deferredHost = new AppInboxHost({
    db, apps: [app], attachTask: () => { throw new Error("Storage temporarily unavailable"); },
  });
  expect(deferredHost.admit(submission).item).toMatchObject({ status: "pending", targetTaskGeneration: 1 });
  deferredHost.close();
  const original = config.resourceStore.readTask("work/one")!;
  observeAppTaskIntent(config, {
    appAgent: "example-owner", creator: { appId: "example" }, creatorRevision: true,
    intent: { ...original.spec, id: "work/one", outcome: "Revised requirements" },
  });
  expect(config.resourceStore.readTask("work/one")?.metadata.generation).toBe(2);
  const restarted = openState(path);
  connections.push(restarted.resourceStore.db);
  const host = new AppInboxHost({ db: restarted.resourceStore.db, apps: [app], attachTask: (input) => admitTaskInput(restarted, input) });
  setSystemTime(new Date(getAppInboxItem(db, submission.id)!.availableAt! + 1));
  await host.recoverAdmissions();
  expect(host.get(submission.id)).toMatchObject({
    status: "done", handling: { phase: "failed", reason: expect.stringContaining("current generation 2") },
  });
  expect(config.resourceStore.readTaskContext({ taskIds: [], admissionIds: [`task:${submission.id}`] }).appTaskAdmissions?.[`task:${submission.id}`]).toBeUndefined();
  expect(host.admit(submission).created).toBe(false);
  expect(() => host.admit({ ...submission, targetTaskGeneration: 2 })).toThrow("different input");
  host.close();
});

it("returns an accepted exact admission after requirements advance or close, and rejects fresh input to closed work", () => {
  const { db, config, input } = fixture();
  admitTaskInput(config, input);
  const item = createAppInboxItem(db, {
    id: "accepted-feedback", appId: "example", targetTaskId: "work/one", targetTaskGeneration: 1,
    source: { kind: "human", id: "operator" }, input: { kind: "feedback", data: {} },
  }).item;
  const admission = {
    appId: item.appId, attachment: { kind: "existing" as const, taskId: item.targetTaskId! },
    inputContext: { id: item.id, input: item.input, source: item.source },
    idempotencyKey: `task:${item.id}`, inboxInputId: item.id,
  };
  const accepted = admitTaskInput(config, admission);
  const current = config.resourceStore.readTask("work/one")!;
  observeAppTaskIntent(config, {
    appAgent: "example-owner", creator: { appId: "example" }, creatorRevision: true,
    intent: { ...current.spec, id: "work/one", outcome: "Revised requirements" },
  });
  expect(admitTaskInput(config, admission)).toMatchObject({ generation: accepted.generation, changed: false });
  const revised = config.resourceStore.readTask("work/one")!;
  cancelAppTask(config, {
    appId: "example", taskId: "work/one", expectedGeneration: revised.metadata.generation,
    expectedResourceVersion: revised.metadata.resourceVersion, reason: "Closed fixture",
  });
  expect(admitTaskInput(config, admission)).toMatchObject({ generation: accepted.generation, changed: false });
  const fresh = createAppInboxItem(db, {
    id: "closed-feedback", appId: "example", targetTaskId: "work/one", targetTaskGeneration: revised.metadata.generation,
    source: item.source, input: item.input,
  }).item;
  expect(() => admitTaskInput(config, {
    ...admission, inboxInputId: fresh.id, idempotencyKey: `task:${fresh.id}`,
    inputContext: { id: fresh.id, input: fresh.input, source: fresh.source },
  })).toThrow();
  expect(config.resourceStore.readTask("work/one")?.metadata.generation).toBe(2);
});

function frozenSubscription() {
  const f = fixture();
  const { db, config, input } = f;
  admitTaskInput(config, input);
  const eventId = Number(db.prepare("INSERT INTO events(event_type,timestamp,data) VALUES ('probe.changed',?,'{}')")
    .run(Date.now()).lastInsertRowid);
  const route = { kind: "inbox" as const, appId: "example", routeId: "probe", conditionTaskIds: [],
    input: { kind: "example", data: { subject: "sensor-1" } } };
  createAppEventAdmissionPlan(db, { eventId, registrySnapshotId: "original", registryGeneration: 1, routes: [route] });
  const submission = { ...appEventInboxSubmission(eventId, route), id: "subscription" };
  const item = createAppInboxItem(db, submission).item;
  const request = { appId: item.appId, attachment: testAttachment(), idempotencyKey: `task:${item.id}`,
    inboxInputId: item.id, inputContext: { id: item.id, source: item.source, input: item.input } };
  function end(closed = false) {
    if (closed) finishTask(config);
    const task = config.resourceStore.readTask("work/one")!;
    const fence = { appId: item.appId, taskId: task.metadata.id, expectedGeneration: task.metadata.generation,
      expectedResourceVersion: task.metadata.resourceVersion, reason: "retired" };
    return closed ? closeAppTask(config, { ...fence, afterResult: task.status.observedAttemptId! }).closure
      : cancelAppTask(config, fence).cancellation;
  }
  return { ...f, eventId, submission, item, request, end };
}

it.each(["closed", "cancelled"])("retains frozen %s delivery across process death before and after receipt commit", async kind => {
  const { config, path, db, submission, eventId, end } = frozenSubscription();
  const closure = end(kind === "closed");
  const before = readTaskSnapshot(config);
  expect(await worker(path, "subscription-before")).toEqual({ exitCode: 137, stderr: "" });
  expect(getAppInboxItem(db, submission.id)?.status).toBe("pending");
  expect(await worker(path, "subscription-after")).toEqual({ exitCode: 137, stderr: "" });
  const receipt = getAppInboxItem(db, submission.id)!;
  expect(receipt).toMatchObject({ status: "done", result: { result: { disposition: "terminal-non-delivery",
    eventId, closureKind: kind, closure: JSON.parse(JSON.stringify(closure)), routeId: "probe", requestId: submission.id, review: "unresolved" } } });
  expect(receipt.waitingOn).toBeUndefined();
  expect(getAppEventAdmissionPlan(db, eventId)?.commands[0]?.status).toBe("pending");
  expect(readTaskSnapshot(config)).toEqual(before);
  const restart = openState(path);
  connections.push(restart.resourceStore.db);
  reopenAppTask(restart, { appId: "example", taskId: closure.taskId, expectedGeneration: closure.generation,
    expectedResourceVersion: closure.resourceVersion, reason: "fixture", controlKey: "fixture-reopen" });
  let mapped = 0;
  const host = new AppInboxHost({ db: restart.resourceStore.db, apps: [defineApp({ id: "example", agent: "example-owner",
    version: 1, inputSchema: Type.Unknown(), tasks: {}, task() { mapped++; return testAttachment("other"); } })],
    attachTask: input => admitTaskInput(restart, input) });
  try {
    expect(host.admit(submission)).toEqual({ created: false, item: receipt });
    await host.recoverAdmissions();
    expect(mapped).toBe(0);
    expect(listDeliveryReviews(db, "example")).toHaveLength(1);
  } finally { host.close(); }
});

it.each([true, false])("serializes competing subscription and cancellation writers (cancel first: %j)", async cancelFirst => {
  const { config, path, db, request, item, end } = frozenSubscription();
  const writer = config.resourceStore.db;
  let child!: ReturnType<typeof worker>;
  stateTransaction(writer, () => {
    if (cancelFirst) end();
    else expect(admitTaskInput(config, request).kind).toBe("observed");
    child = worker(path, cancelFirst ? "subscription-race-admit" : "subscription-race-cancel");
    const deadline = performance.now() + 3000;
    while (!existsSync(`${path}.contended`) && performance.now() < deadline) Bun.sleepSync(5);
    expect(existsSync(`${path}.contended`)).toBe(true);
  });
  expect(await child).toEqual({ exitCode: 0, stderr: "" });
  expect(config.resourceStore.isCancelled("work/one")).toBe(true);
  const saved = getAppInboxItem(db, item.id)!;
  if (cancelFirst) expect(saved.handling?.phase).toBe("undelivered");
  else {
    expect(saved.waitingOn?.id).toBe("work/one");
    expect(admitTaskInput(config, request)).toMatchObject({ kind: "observed", changed: false });
  }
});

it("requires exact frozen content and an evidenced App decision; continuing owners must be open", () => {
  const { root, config, db, request, item, eventId, end } = frozenSubscription();
  end();
  db.prepare("UPDATE app_inbox_items SET input_data = '{}' WHERE id = ?").run(item.id);
  expect(() => admitTaskInput(config, { ...request, inputContext: { ...request.inputContext,
    input: { kind: item.input.kind, data: {} } } })).toThrow("closed or cancelled");
  db.prepare("UPDATE app_inbox_items SET input_data = ? WHERE id = ?").run(JSON.stringify(item.input.data), item.id);
  expect(admitTaskInput(config, request).kind).toBe("undelivered");
  markAppEventAdmissionCommandAdmitted(db, { eventId, appId: item.appId });
  expect(completeAppEventAdmissionPlan(db, eventId)).toBe(true);
  const frozen = getAppEventAdmissionPlan(db, eventId)!;
  expect(frozen.commands[0]?.status).toBe("admitted");
  const day = 86_400_000;
  const now = Date.now();
  db.prepare("UPDATE events SET timestamp = ? WHERE id = ?").run(now - 7 * day, eventId);
  const maintain = () => runDbMaintenancePass(root, { now, batchSize: 1 });
  const event = () => db.prepare("SELECT event_type FROM events WHERE id = ?").get(eventId);
  const checkRetention = () => {
    // A protected Event must not consume the only maintenance slot.
    db.prepare("INSERT INTO events(event_type,timestamp,data) VALUES ('eligible',?,'{}')").run(now - 6 * day);
    expect(maintain().deleted.events).toBe(1);
    expect(event()).toMatchObject({ event_type: "probe.changed" });
    expect(getAppEventAdmissionPlan(db, eventId)).toEqual(frozen);
  };
  checkRetention();
  const reviews = () => listDeliveryReviews(db, item.appId);
  const judge = (decision: string, evidence: string, ownerTaskId?: string) => {
    const taskId = "review";
    admitTaskInput(config, { appId: item.appId, attachment: testAttachment(taskId), idempotencyKey: crypto.randomUUID(),
      inputContext: request.inputContext });
    const claim = claimObservedAppTask(config, { taskId, appAgent: config.agent, handler: "agent:example-owner" });
    if (claim.kind !== "claimed") throw new Error(claim.kind);
    expect(completeAppTask(config, claim, { summary: "Reviewed", result: { deliveryJudgment: {
      eventId, requestId: item.id, decision, evidence, ownerTaskId } } }).status).toBe("applied");
    return claim.attemptId;
  };
  judge("obsolete", " ");
  judge("continuing", "work still needed", "work/one");
  expect(reviews()[0]?.review).toBe("unresolved");
  judge("continuing", "owner accepted sensor-1", "review");
  expect(reviews()[0]?.review).toBe("continuing");
  checkRetention();
  const attemptId = judge("obsolete", "sensor-1 retired per inventory 7");
  expect(reviews()).toEqual([]);
  expect(getAppInboxItem(db, item.id)?.result?.result).toMatchObject({ review: "obsolete", judgment: { attemptId } });
  expect(config.resourceStore.isCancelled("work/one")).toBe(true);
  maintain();
  expect(event()).toBeFalsy();
  expect(getAppEventAdmissionPlan(db, eventId)).toBeNull();
  expect(db.prepare("SELECT 1 FROM app_event_admission_commands WHERE event_id = ?").get(eventId)).toBeFalsy();
});

it("seeks due delivery reviews past notified history without notifying future receipts", async () => {
  const { db, config, request, item, end } = frozenSubscription();
  end();
  expect(admitTaskInput(config, request).kind).toBe("undelivered");
  const now = Date.now();
  const seed = (id: string, deadline: number | null) => {
    createAppInboxItem(db, { id, appId: item.appId, source: item.source, input: item.input });
    db.prepare(`UPDATE app_inbox_items SET status = 'done', review_at = ?, (handling, result) =
      (SELECT handling, result FROM app_inbox_items WHERE id = ?) WHERE id = ?`).run(deadline, item.id, id);
  };
  for (let i = 0; i < 128; i++) seed(`history-${i}`, null);
  seed("future", now + 1);
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${DUE_DELIVERY_REVIEWS}`).all(now);
  expect(plan.map(row => row.detail).join(" ")).toMatch(/SEARCH .*idx_app_inbox_undelivered_due .*review_at</);
  expect(db.prepare(DUE_DELIVERY_REVIEWS).all(now)).toEqual([{ id: item.id }]);
  const reports: string[] = [];
  const host = new AppInboxHost({ db, now: () => now,
    apps: [defineApp({ id: "example", agent: "example-owner", version: 1, inputSchema: Type.Unknown(),
      tasks: {}, task: () => testAttachment() })],
    onRequestUpdated(receipt) { reports.push(receipt.id); return true; },
  });
  try {
    await host.recoverAdmissions();
    await host.recoverAdmissions();
    expect(reports).toEqual([item.id]);
    expect(db.prepare(DUE_DELIVERY_REVIEWS).all(now + 1)).toEqual([{ id: "future" }]);
    expect(listDeliveryReviews(db, item.appId, "", 200)).toHaveLength(130);
  } finally { host.close(); }
});

it("keeps the same owner subject after lost notification, restart, and successful publication", async () => {
  const { db, path, config, request, item, eventId, end } = frozenSubscription();
  end();
  expect(admitTaskInput(config, request).kind).toBe("undelivered");
  let now = Date.now();
  let reports = 0;
  const start = (connection: SqliteDb) => new AppInboxHost({ db: connection, now: () => now,
    apps: [defineApp({ id: "example", agent: "example-owner", version: 1, inputSchema: Type.Unknown(),
      tasks: {}, task: () => testAttachment("drift") })],
    onRequestUpdated() {
      if (++reports === 1) throw new Error("publication unavailable");
      return true;
    },
  });
  const first = start(db);
  try {
    await first.recoverAdmissions();
    await first.recoverAdmissions();
    expect(reports).toBe(1);
    now = first.get(item.id)!.reviewAt!;
  } finally { first.close(); }
  const restart = openState(path);
  connections.push(restart.resourceStore.db);
  const next = start(restart.resourceStore.db);
  try {
    expect(listDeliveryReviews(db, item.appId)[0]).toMatchObject({ eventId, requestId: item.id, review: "unresolved" });
    await next.recoverAdmissions();
    await next.recoverAdmissions();
    expect(reports).toBe(2);
    expect(next.get(item.id)?.reviewAt).toBeUndefined();
    expect(listDeliveryReviews(db, item.appId)[0]?.review).toBe("unresolved");
    expect(admitTaskInput(restart, { ...request, attachment: testAttachment("drift") }))
      .toMatchObject({ kind: "undelivered", taskId: "work/one" });
    expect(restart.resourceStore.readTask("drift")).toBeNull();
  } finally { next.close(); }
});

it.each([false, true])("excludes rejected reviews across restart without claiming delivery (legacy: %s)", async legacy => {
  const { db, path, config, item, eventId } = frozenSubscription();
  db.prepare(`UPDATE events SET event_type = 'app.input.admission.failed', source = 'app-inbox' WHERE id = ?`).run(eventId);
  let reports = 0;
  const start = (state: typeof config) => new AppInboxHost({
    db: state.resourceStore.db,
    apps: [defineApp({ id: "example", agent: "example-owner", version: 1, inputSchema: Type.Unknown(),
      tasks: {}, task: () => ({ kind: "existing", taskId: "missing" }) })],
    attachTask: request => admitTaskInput(state, request),
    onRequestUpdated() { reports++; return true; },
  });
  const host = start(config);
  host.recoverAdmission(item.id);
  expect(host.get(item.id)).toMatchObject({ status: "done", handling: { phase: "failed" },
    result: { result: { disposition: "admission-rejected" } } });
  host.close();
  if (legacy) db.prepare(`UPDATE app_inbox_items SET recovery_json =
    json_remove(recovery_json, '$."input-admission".suppressedAt') WHERE id = ?`).run(item.id);
  const restart = openState(path);
  connections.push(restart.resourceStore.db);
  const resumed = start(restart);
  const selected: string[] = [];
  const recover = resumed.recoverAdmission.bind(resumed);
  resumed.recoverAdmission = id => { selected.push(id); recover(id); };
  try {
    await resumed.recoverAdmissions();
    await resumed.recoverAdmissions();
    expect(selected.filter(id => id === item.id)).toEqual(legacy ? [item.id] : []);
    const evidence = resumed.get(item.id)?.recovery?.["input-admission"];
    expect(evidence?.suppressedAt).toBeNumber();
    expect(evidence?.reportedAt).toBeUndefined();
    expect(reports).toBe(0);
  } finally { resumed.close(); }
});
