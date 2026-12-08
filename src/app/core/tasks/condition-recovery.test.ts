import { expect, setSystemTime, spyOn, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Condition } from "@may-agent/sdk/app";
import { appTaskRuntimeTestSuite } from "../../../../test/fixtures/app-task-runtime.js";
import { openDatabase } from "../../../lib/db.js";
import { DbWriter } from "../../../lib/db-writer.js";
import { closeDb, getDb } from "../../../lib/db/connection.js";
import { EVENT_ROW_ID } from "../events/bus.js";
import { appInputFeedbackEvent } from "../inbox/input-result.js";
import { createAppEventAdmissionPlan, getAppEventAdmissionPlan } from "../state/app-event-admission-store.js";
import { createAppInboxItem, reuseAppInboxSubmission } from "../state/app-inbox-store.js";
import { AppTaskResourceStore } from "../state/app-task-resource-store.js";
import { admitTaskInput, linkTaskInput } from "../state/inbox.js";
import { matchesAppTaskCondition, trackAppTaskConditionEventForTasks } from "./app-task-condition-tracker.js";
import {
  cancelAppTask,
  claimObservedAppTask,
  deferAppTask,
  observeAppTaskIntent,
  reportAppTaskFailure,
} from "./app-task-reconciler.js";
import { recoverTaskConditions } from "./dependency-admission.js";
import type { AppTaskRuntimeDescriptor } from "./runtime-definition.js";

const { fixture, eventBus, definition, options, loadedTaskConfig } = appTaskRuntimeTestSuite();
const source = "app:sample:observer:reader";
const fresh = { state: "ready", source, timestamp: { gte: 2000 } };

function recoveryFixture() {
  const f = fixture();
  const bus = eventBus();
  const opts = options(f, bus);
  setSystemTime(new Date(2000));
  let config = loadedTaskConfig(f);
  const persist = () => bus.setPersistenceSubscriber(new DbWriter(opts.persistDir).handler);
  persist();
  return {
    ...f,
    get config() {
      return config;
    },
    get db() {
      return getDb(opts.persistDir);
    },
    wait(id: string, expected: Record<string, unknown>, subject = "resource:sample", others: Condition[] = []) {
      observeAppTaskIntent(config, {
        appAgent: "sample-owner",
        intent: {
          id,
          parentId: "operations",
          outcome: "Review the exact fact",
          acceptance: ["Evidence received"],
        },
      });
      const claim = claimObservedAppTask(config, { taskId: id, appAgent: "sample-owner", handler: "agent" });
      if (claim.kind !== "claimed") throw new Error(`Expected claim, got ${claim.kind}`);
      deferAppTask(config, claim, {
        disposition: "waiting",
        summary: "Await evidence",
        conditions: [{ id: `${id}:ready`, type: "sample.observed", subject, expected, owner: "app:sample" }, ...others],
      });
    },
    publish(timestamp: number, data: Record<string, unknown> = {}) {
      return bus.emit({
        type: "sample.observed",
        source,
        owner: "app:sample",
        timestamp,
        target: { project: "sample", sessionId: "provider" },
        data: { resource: "sample", state: "ready", ...data },
      });
    },
    emitEvent(event: Parameters<typeof bus.emit>[0]) {
      return bus.emit(event);
    },
    recover() {
      const descriptor: AppTaskRuntimeDescriptor = {
        id: "sample",
        appDir: f.appDir,
        projectDir: f.appDir,
        agent: "sample-owner",
        app: definition(),
        reconciliationPaused: false,
        resourceStore: config.resourceStore,
      };
      return recoverTaskConditions(opts, descriptor, config);
    },
    reopen() {
      closeDb(opts.persistDir);
      config = loadedTaskConfig(f);
      persist();
    },
  };
}

test("Condition recovery and live admission agree on event time across a database reopen", () => {
  const f = recoveryFixture();
  f.wait("work", fresh, "resource:sample", [
    {
      id: "approval",
      type: "approval.submitted",
      subject: "approval:independent",
      expected: true,
      owner: "human:reviewer",
    },
  ]);
  setSystemTime(new Date(3000));
  const stale = f.publish(1000, { timestamp: 9000 });
  const eventId = Number(stale[EVENT_ROW_ID]);
  expect(
    f.db
      .prepare("SELECT timestamp, json_extract(envelope_json, '$.timestamp') AS event_time FROM events WHERE id = ?")
      .get(eventId),
  ).toEqual({ timestamp: 3000, event_time: 1000 });
  const live = { ...stale, eventId };
  expect(trackAppTaskConditionEventForTasks(f.config, live, ["work"])).toEqual([]);
  expect(f.recover()).toEqual([]);
  f.reopen();
  expect(f.recover()).toEqual([]);
  expect(f.config.resourceStore.readTaskConditions("work").map((c) => c.status.state)).toEqual(["unknown", "unknown"]);

  f.wait("history", { state: "ready", source });
  expect(f.recover()).toEqual(["history"]);
  expect(f.config.resourceStore.readTaskContext({ taskIds: ["history"] }).taskTriggers?.history?.event).toMatchObject({
    eventId,
    timestamp: 1000,
    data: stale.data,
  });

  setSystemTime(new Date(4000));
  const current = f.publish(2500);
  expect(
    matchesAppTaskCondition(
      f.config.resourceStore.readTaskConditions("work").find((c) => c.metadata.id === "work:ready"),
      current,
    ),
  ).toBe(true);
  f.reopen();
  expect(f.recover()).toEqual(["work"]);
  const context = f.config.resourceStore.readTaskContext({ taskIds: ["work"] });
  expect(context.conditions?.approval?.status.state).toBe("unknown");
  expect(context.taskTriggers?.work?.event).toMatchObject({
    eventId: Number(current[EVENT_ROW_ID]),
    timestamp: 2500,
    data: current.data,
  });
  const trigger = structuredClone(context.taskTriggers?.work);
  expect(f.recover()).toEqual([]);
  expect(f.config.resourceStore.readTaskContext({ taskIds: ["work"] }).taskTriggers?.work).toEqual(trigger);
});

test("Condition recovery reads the complete verified body and saved envelope target", () => {
  const f = recoveryFixture();
  const proof = "Full source evidence. ".repeat(1000);
  f.wait("work", { ...fresh, proof }, "session:provider");
  setSystemTime(new Date(3000));
  const event = f.publish(2500, { proof });
  expect(
    f.db.prepare("SELECT body_ref FROM events WHERE id = ?").get(Number(event[EVENT_ROW_ID]))?.body_ref,
  ).toBeString();
  f.reopen();
  expect(f.recover()).toEqual(["work"]);
  expect(f.config.resourceStore.readTaskContext({ taskIds: ["work"] }).taskTriggers?.work?.event).toMatchObject({
    timestamp: 2500,
    target: event.target,
    data: event.data,
  });
});

test.each(["envelope", "inline body", "missing artifact", "corrupt artifact"])(
  "Condition recovery cannot prove a wait with a damaged %s",
  (damage) => {
    const f = recoveryFixture();
    f.wait("work", fresh);
    setSystemTime(new Date(3000));
    const event = f.publish(2500, damage.includes("artifact") ? { proof: "Evidence. ".repeat(2000) } : {});
    const id = Number(event[EVENT_ROW_ID]);
    if (damage === "envelope")
      f.db
        .prepare("UPDATE events SET envelope_json = json_set(envelope_json, '$.timestamp', 'damaged') WHERE id = ?")
        .run(id);
    else if (damage === "inline body")
      f.db.prepare("UPDATE events SET data = json_set(data, '$.state', 'ready', '$.changed', 1) WHERE id = ?").run(id);
    else {
      const row = f.db.prepare("SELECT body_ref FROM events WHERE id = ?").get(id)!;
      const path = join(f.root, "state", String(row.body_ref));
      if (damage === "missing artifact") rmSync(path);
      else writeFileSync(path, JSON.stringify({ resource: "sample", state: "ready", proof: "Altered" }));
    }
    f.reopen();
    expect(f.recover()).toEqual([]);
    expect(f.config.resourceStore.readTaskConditions("work")[0]?.status.state).toBe("unknown");
  },
);

test("Condition recovery retains the known publication time of pre-envelope history", () => {
  const f = recoveryFixture();
  f.wait("work", fresh);
  setSystemTime(new Date(3000));
  const event = f.publish(1000);
  f.db.prepare("UPDATE events SET envelope_json = NULL WHERE id = ?").run(Number(event[EVENT_ROW_ID]));
  f.reopen();
  expect(f.recover()).toEqual(["work"]);
  expect(f.config.resourceStore.readTaskContext({ taskIds: ["work"] }).taskTriggers?.work?.event).toMatchObject({
    timestamp: 3000,
    data: event.data,
  });
});

test("Condition recovery leaves the WAL writer slot free for Inbox admission writes during journal scan and hydration", () => {
  const f = recoveryFixture();
  const proof = "Artifact body hydrated during recovery. ".repeat(1000);
  f.wait("work", { ...fresh, proof });
  setSystemTime(new Date(3000));
  const event = f.publish(2500, { proof });
  const eventId = Number(event[EVENT_ROW_ID]);
  expect(f.db.prepare("SELECT body_ref FROM events WHERE id = ?").get(eventId)?.body_ref).toBeString();
  f.reopen();

  const writer = openDatabase(join(f.root, "state", "may.db"));
  writer.exec("PRAGMA busy_timeout = 0");
  const prepare = f.db.prepare.bind(f.db);
  let scanPausedWrites = 0;
  let hydrationPausedWrites = 0;
  let inboxItemId = "";

  const spy = spyOn(f.db, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql);
    if (sql.includes("FROM events") && sql.includes("ORDER BY id DESC") && sql.includes("LIMIT 2000")) {
      return {
        ...statement,
        all: (...params: unknown[]) => {
          const rows = statement.all(...params);
          // Pause mid-scan: a second connection with busy_timeout=0 must be able
          // to take BEGIN IMMEDIATE for an App event admission plan write.
          createAppEventAdmissionPlan(writer, {
            eventId,
            registrySnapshotId: "boot:1",
            registryGeneration: 1,
            now: 3100,
            routes: [
              {
                appId: "sample",
                kind: "inbox",
                routeId: "concurrent-admission",
                input: { kind: "goal", data: { title: "concurrent" } },
                conditionTaskIds: [],
              },
            ],
          });
          scanPausedWrites += 1;
          return rows;
        },
      };
    }
    if (sql.includes("SELECT event_type, source, owner, data, envelope_json, body_ref")) {
      return {
        ...statement,
        get: (...params: unknown[]) => {
          const row = statement.get(...params);
          // Pause mid-hydration: a second connection with busy_timeout=0 must be
          // able to write and correlate an App inbox item while payloads hydrate.
          const created = createAppInboxItem(writer, {
            appId: "sample",
            source: { kind: "app", id: "caller" },
            input: { kind: "goal", data: { title: "during-hydration" } },
            idempotencyKey: "concurrent-hydration-write",
            now: 3200,
          });
          inboxItemId = created.item.id;
          const linked = reuseAppInboxSubmission(writer, {
            appId: "sample",
            source: { kind: "app", id: "caller" },
            input: { kind: "goal", data: { title: "during-hydration" } },
            idempotencyKey: "concurrent-hydration-write",
            originEventId: eventId,
            now: 3250,
          });
          expect(linked?.item.originEventId).toBe(eventId);
          hydrationPausedWrites += 1;
          return row;
        },
      };
    }
    return statement;
  });

  try {
    expect(f.recover()).toEqual(["work"]);
    expect(scanPausedWrites).toBe(1);
    expect(hydrationPausedWrites).toBe(1);
    expect(getAppEventAdmissionPlan(writer, eventId)?.commands[0]?.routeId).toBe("concurrent-admission");
    expect(writer.prepare("SELECT origin_event_id FROM app_inbox_items WHERE id = ?").get(inboxItemId)).toEqual({
      origin_event_id: eventId,
    });
    expect(f.config.resourceStore.readTaskConditions("work")[0]?.status.state).toBe("true");
  } finally {
    spy.mockRestore();
    writer.close();
  }
});

test("Condition recovery rechecks eligibility under the write lock when concurrent live delivery advances a Condition", () => {
  const f = recoveryFixture();
  // 1. One-shot Condition satisfied concurrently while scan is paused.
  f.wait("oneshot", fresh);
  // 2. Continuous Condition updated concurrently with a newer snapshot while scan is paused.
  observeAppTaskIntent(f.config, {
    appAgent: "sample-owner",
    intent: {
      id: "continuous-work",
      parentId: "operations",
      outcome: "Track latest continuous state",
      acceptance: ["Latest state observed"],
    },
  });
  const continuousClaim = claimObservedAppTask(f.config, {
    taskId: "continuous-work",
    appAgent: "sample-owner",
    handler: "agent",
  });
  if (continuousClaim.kind !== "claimed") throw new Error(`Expected claim, got ${continuousClaim.kind}`);
  deferAppTask(f.config, continuousClaim, {
    disposition: "waiting",
    summary: "Watch continuous resource",
    conditions: [
      {
        id: "continuous-work:state",
        type: "sample.observed",
        subject: "resource:sample",
        expected: { source, state: "ready" },
        owner: "app:sample",
        mode: "continuous",
      },
    ],
  });

  setSystemTime(new Date(3000));
  const scanned = f.publish(2500, { fingerprint: "fp-old" });
  const scannedId = Number(scanned[EVENT_ROW_ID]);
  f.reopen();

  const writer = openDatabase(join(f.root, "state", "may.db"));
  writer.exec("PRAGMA busy_timeout = 0");
  const writerStore = AppTaskResourceStore.activeFromDb(writer, "sample")!;
  const writerConfig = { ...f.config, resourceStore: writerStore };
  const prepare = f.db.prepare.bind(f.db);
  let concurrentUpdates = 0;

  const spy = spyOn(f.db, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql);
    if (sql.includes("FROM events") && sql.includes("ORDER BY id DESC") && sql.includes("LIMIT 2000")) {
      return {
        ...statement,
        all: (...params: unknown[]) => {
          const rows = statement.all(...params);
          // Deliver a newer live event on the second connection while the
          // recovery scan is paused between unlocked read and mutation.
          const liveEvent = {
            type: "sample.observed",
            source,
            owner: "app:sample",
            timestamp: 2600,
            eventId: scannedId + 100,
            data: { resource: "sample", state: "ready", fingerprint: "fp-newer" },
          };
          expect(
            trackAppTaskConditionEventForTasks(writerConfig, liveEvent, ["oneshot", "continuous-work"]),
          ).toHaveLength(2);
          concurrentUpdates += 1;
          return rows;
        },
      };
    }
    return statement;
  });

  try {
    // Rechecking inside the mutation transaction must skip both Tasks because
    // the one-shot Condition is now satisfied and the continuous Condition
    // already advanced past the pre-scan snapshot.
    expect(f.recover()).toEqual([]);
    expect(concurrentUpdates).toBe(1);
    expect(f.config.resourceStore.readTaskConditions("oneshot")[0]?.status.state).toBe("true");
    const continuousCond = f.config.resourceStore.readTaskConditions("continuous-work")[0]!;
    expect(continuousCond.status.deliveredFingerprints?.["continuous-work"]).toBe("fp-newer:0");
    expect(
      (f.config.resourceStore.readTaskContext({ taskIds: ["continuous-work"] }).taskTriggers?.["continuous-work"]?.event
        .data as Record<string, unknown>)?.fingerprint,
    ).toBe("fp-newer");
  } finally {
    spy.mockRestore();
    writer.close();
  }
});

function setupDelegatedFeedback(
  f: ReturnType<typeof recoveryFixture>,
  callerId: string,
  workerId: string,
  admissionKey: string,
  includeFailure: boolean,
) {
  const { item } = createAppInboxItem(f.db, {
    appId: "sample",
    source: { kind: "app", id: "sample" },
    input: { kind: "goal", data: { title: workerId } },
    idempotencyKey: admissionKey,
    now: 2000,
  });
  observeAppTaskIntent(f.config, {
    appAgent: "sample-owner",
    intent: {
      id: workerId,
      parentId: "operations",
      outcome: "Run delegated work",
      acceptance: ["Delegated work finished"],
    },
  });
  admitTaskInput(f.config, {
    appId: "sample",
    attachment: { kind: "existing", taskId: workerId },
    idempotencyKey: admissionKey,
    inputContext: {
      id: item.id,
      source: { kind: "app", id: "sample" },
      input: { kind: "goal", data: { title: workerId } },
    },
  });
  linkTaskInput(f.db, item.id, workerId, admissionKey, 2000);

  const progressClaim = claimObservedAppTask(f.config, {
    taskId: workerId,
    appAgent: "sample-owner",
    handler: "agent",
  });
  if (progressClaim.kind !== "claimed") throw new Error(`Expected claim, got ${progressClaim.kind}`);
  deferAppTask(f.config, progressClaim, {
    disposition: "waiting",
    continue: true,
    report: true,
    summary: `${workerId} saved progress v1`,
    facts: ["progress:v1"],
  });

  if (includeFailure) {
    const failureClaim = claimObservedAppTask(f.config, {
      taskId: workerId,
      appAgent: "sample-owner",
      handler: "agent",
    });
    if (failureClaim.kind !== "claimed") throw new Error(`Expected claim, got ${failureClaim.kind}`);
    reportAppTaskFailure(f.config, failureClaim, {
      summary: `${workerId} saved failure v2`,
      facts: ["failure:v2"],
    });
  }

  observeAppTaskIntent(f.config, {
    appAgent: "sample-owner",
    intent: {
      id: callerId,
      parentId: "operations",
      outcome: "Track delegated progress",
      acceptance: ["Progress observed"],
    },
  });
  const callerClaim = claimObservedAppTask(f.config, {
    taskId: callerId,
    appAgent: "sample-owner",
    handler: "agent",
  });
  if (callerClaim.kind !== "claimed") throw new Error(`Expected claim, got ${callerClaim.kind}`);
  deferAppTask(f.config, callerClaim, {
    disposition: "waiting",
    summary: "Watch delegated feedback",
    conditions: [
      {
        id: `app-request:${item.id}`,
        type: "app.dependency.updated",
        subject: `id:${item.id}`,
        expected: { kind: "app" },
        owner: "app:sample",
        mode: "continuous",
      },
    ],
  });
  return item;
}

test("Condition recovery fences stale continuous app.dependency.updated feedback while allowing its own sequential writes", () => {
  const f = recoveryFixture();

  // 1. Concurrent live delivery races with feedback recovery for caller-raced.
  const racedItem = setupDelegatedFeedback(f, "caller-raced", "worker-raced", "ask:raced", false);
  // 2. Recovery itself writes two sequential reports for caller-multi without live interference.
  setupDelegatedFeedback(f, "caller-multi", "worker-multi", "ask:multi", true);
  f.reopen();

  const writer = openDatabase(join(f.root, "state", "may.db"));
  writer.exec("PRAGMA busy_timeout = 0");
  const writerStore = AppTaskResourceStore.activeFromDb(writer, "sample")!;
  const writerConfig = { ...f.config, resourceStore: writerStore };
  const prepare = f.db.prepare.bind(f.db);
  let liveDelivered = 0;

  const spy = spyOn(f.db, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql);
    if (sql.includes("FROM app_inbox_items") && sql.includes("WHERE id = ?")) {
      return {
        ...statement,
        get: (...params: unknown[]) => {
          const row = statement.get(...params);
          if (params[0] === racedItem.id && liveDelivered === 0) {
            const liveFeedback = appInputFeedbackEvent(
              racedItem,
              {
                state: "waiting",
                attemptId: "attempt-live-v2",
                reportRevision: 2,
                summary: "worker-raced live progress v2",
                facts: ["progress:v2"],
              },
              "blocked",
            )!;
            expect(trackAppTaskConditionEventForTasks(writerConfig, liveFeedback, ["caller-raced"])).toEqual([
              { taskId: "caller-raced", conditionId: `app-request:${racedItem.id}` },
            ]);
            liveDelivered += 1;
          }
          return row;
        },
      };
    }
    return statement;
  });

  try {
    // Only caller-multi should be recovered; caller-raced must be fenced because
    // live delivery already advanced its continuous Condition's resourceVersion.
    expect(f.recover()).toEqual(["caller-multi"]);
    expect(liveDelivered).toBe(1);

    const racedCondition = f.config.resourceStore.readTaskConditions("caller-raced")[0]!;
    expect(racedCondition.status.observed).toMatchObject({
      summary: "worker-raced live progress v2",
      reportRevision: 2,
    });
    const racedTrigger = f.config.resourceStore.readTaskContext({ taskIds: ["caller-raced"] }).taskTriggers?.[
      "caller-raced"
    ];
    const racedEvents = racedTrigger?.events ?? (racedTrigger ? [{ event: racedTrigger.event }] : []);
    expect(racedEvents).toHaveLength(1);
    expect((racedEvents[0]?.event.data as Record<string, unknown>)?.summary).toBe("worker-raced live progress v2");

    // Recovery's own first write (progress v1) must update its local snapshot so
    // the second saved report (failure v2) still applies in the same recovery pass.
    const multiCondition = f.config.resourceStore.readTaskConditions("caller-multi")[0]!;
    expect(multiCondition.status.observed).toMatchObject({
      summary: "worker-multi saved failure v2",
      reportRevision: 2,
    });
    const multiTrigger = f.config.resourceStore.readTaskContext({ taskIds: ["caller-multi"] }).taskTriggers?.[
      "caller-multi"
    ];
    const multiEvents = multiTrigger?.events ?? (multiTrigger ? [{ event: multiTrigger.event }] : []);
    expect(multiEvents.map((entry) => (entry.event.data as Record<string, unknown>)?.summary)).toEqual([
      "worker-multi saved progress v1",
      "worker-multi saved failure v2",
    ]);
  } finally {
    spy.mockRestore();
    writer.close();
  }
});

test("Condition recovery fences saved continuous feedback when live revision 2 arrives during the unlocked journal query", () => {
  const f = recoveryFixture();

  // 1. Concurrent live delivery arrives during the unlocked journal query, before saved-feedback selection.
  const racedItem = setupDelegatedFeedback(f, "caller-raced", "worker-raced", "ask:raced", false);
  // 2. Unraced caller still recovers both sequential saved reports.
  setupDelegatedFeedback(f, "caller-multi", "worker-multi", "ask:multi", true);
  f.reopen();

  const writer = openDatabase(join(f.root, "state", "may.db"));
  writer.exec("PRAGMA busy_timeout = 0");
  const writerStore = AppTaskResourceStore.activeFromDb(writer, "sample")!;
  const writerConfig = { ...f.config, resourceStore: writerStore };
  const prepare = f.db.prepare.bind(f.db);
  let liveDelivered = 0;

  const spy = spyOn(f.db, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql);
    if (sql.includes("FROM events") && sql.includes("event_type IN")) {
      return {
        ...statement,
        all: (...params: unknown[]) => {
          const rows = statement.all(...params);
          if (liveDelivered === 0) {
            const liveFeedback = appInputFeedbackEvent(
              racedItem,
              {
                state: "waiting",
                attemptId: "attempt-live-v2",
                reportRevision: 2,
                summary: "worker-raced live progress v2",
                facts: ["progress:v2"],
              },
              "blocked",
            )!;
            expect(trackAppTaskConditionEventForTasks(writerConfig, liveFeedback, ["caller-raced"])).toEqual([
              { taskId: "caller-raced", conditionId: `app-request:${racedItem.id}` },
            ]);
            liveDelivered += 1;
          }
          return rows;
        },
      };
    }
    return statement;
  });

  try {
    expect(f.recover()).toEqual(["caller-multi"]);
    expect(liveDelivered).toBe(1);

    const racedCondition = f.config.resourceStore.readTaskConditions("caller-raced")[0]!;
    expect(racedCondition.status.observed).toMatchObject({
      summary: "worker-raced live progress v2",
      reportRevision: 2,
    });
    const racedTrigger = f.config.resourceStore.readTaskContext({ taskIds: ["caller-raced"] }).taskTriggers?.[
      "caller-raced"
    ];
    const racedEvents = racedTrigger?.events ?? (racedTrigger ? [{ event: racedTrigger.event }] : []);
    expect(racedEvents).toHaveLength(1);
    expect((racedEvents[0]?.event.data as Record<string, unknown>)?.summary).toBe("worker-raced live progress v2");

    const multiCondition = f.config.resourceStore.readTaskConditions("caller-multi")[0]!;
    expect(multiCondition.status.observed).toMatchObject({
      summary: "worker-multi saved failure v2",
      reportRevision: 2,
    });
    const multiTrigger = f.config.resourceStore.readTaskContext({ taskIds: ["caller-multi"] }).taskTriggers?.[
      "caller-multi"
    ];
    const multiEvents = multiTrigger?.events ?? (multiTrigger ? [{ event: multiTrigger.event }] : []);
    expect(multiEvents.map((entry) => (entry.event.data as Record<string, unknown>)?.summary)).toEqual([
      "worker-multi saved progress v1",
      "worker-multi saved failure v2",
    ]);
  } finally {
    spy.mockRestore();
    writer.close();
  }
});

test("Condition recovery applies a later matching journal event after its own saved-feedback writes without duplicate delivery", () => {
  const f = recoveryFixture();
  const item = setupDelegatedFeedback(f, "caller-journal-chain", "worker-journal-chain", "ask:journal-chain", true);

  // Persist a distinct later matching journal event (revision 3) alongside the
  // saved feedback reports (revisions 1 and 2).
  setSystemTime(new Date(3000));
  const laterJournalFeedback = appInputFeedbackEvent(
    item,
    {
      state: "waiting",
      attemptId: "attempt-journal-v3",
      reportRevision: 3,
      summary: "worker-journal-chain journal progress v3",
      facts: ["progress:v3"],
    },
    "blocked",
  )!;
  f.emitEvent({
    type: laterJournalFeedback.type,
    source: laterJournalFeedback.source,
    owner: laterJournalFeedback.owner,
    timestamp: 3000,
    target: { project: "sample" },
    data: laterJournalFeedback.data,
  });
  f.reopen();

  // First recovery must apply saved feedback (v1, v2) and carry forward its own
  // fenced continuous Condition version so the later journal event (v3) is also
  // observed and queued in the same pass.
  expect(f.recover()).toEqual(["caller-journal-chain"]);

  const condition = f.config.resourceStore.readTaskConditions("caller-journal-chain")[0]!;
  expect(condition.status.observed).toMatchObject({
    summary: "worker-journal-chain journal progress v3",
    reportRevision: 3,
  });
  const trigger = f.config.resourceStore.readTaskContext({ taskIds: ["caller-journal-chain"] }).taskTriggers?.[
    "caller-journal-chain"
  ];
  const queuedSummaries = (trigger?.events ?? (trigger ? [{ event: trigger.event }] : [])).map(
    (entry) => (entry.event.data as Record<string, unknown>)?.summary,
  );
  expect(queuedSummaries).toEqual([
    "worker-journal-chain saved progress v1",
    "worker-journal-chain saved failure v2",
    "worker-journal-chain journal progress v3",
  ]);

  // Repeating recovery must not duplicate delivery.
  expect(f.recover()).toEqual([]);
  const triggerAfterRepeat = f.config.resourceStore.readTaskContext({ taskIds: ["caller-journal-chain"] })
    .taskTriggers?.["caller-journal-chain"];
  const queuedAfterRepeat = (
    triggerAfterRepeat?.events ?? (triggerAfterRepeat ? [{ event: triggerAfterRepeat.event }] : [])
  ).map((entry) => (entry.event.data as Record<string, unknown>)?.summary);
  expect(queuedAfterRepeat).toEqual(queuedSummaries);
});

test("Condition recovery skips saved feedback when the source worker Task is cancelled before replay takes the write lock", () => {
  const f = recoveryFixture();
  setupDelegatedFeedback(f, "caller-cancelled-worker", "worker-cancelled", "ask:cancelled-worker", false);
  f.reopen();

  const writer = openDatabase(join(f.root, "state", "may.db"));
  writer.exec("PRAGMA busy_timeout = 0");
  const writerStore = AppTaskResourceStore.activeFromDb(writer, "sample")!;
  const writerConfig = { ...f.config, resourceStore: writerStore };
  const exec = f.db.exec.bind(f.db);
  let cancelledBeforeTx = 0;

  const spy = spyOn(f.db, "exec").mockImplementation((sql) => {
    if (sql.trim().toUpperCase() === "BEGIN IMMEDIATE" && cancelledBeforeTx === 0) {
      const worker = writerStore.readTask("worker-cancelled")!;
      const cancellation = cancelAppTask(writerConfig, {
        appId: "sample",
        taskId: "worker-cancelled",
        reason: "Owner withdrew delegated worker before replay transaction",
        expectedGeneration: worker.metadata.generation,
        expectedResourceVersion: worker.metadata.resourceVersion,
      });
      expect(cancellation.applied).toBe(true);
      expect(writerStore.isCancelled("worker-cancelled")).toBe(true);
      cancelledBeforeTx += 1;
    }
    return exec(sql);
  });

  try {
    expect(f.recover()).toEqual([]);
    expect(cancelledBeforeTx).toBe(1);

    const condition = f.config.resourceStore.readTaskConditions("caller-cancelled-worker")[0]!;
    expect(condition.status.state).toBe("unknown");
    expect(condition.status.observed).toBeUndefined();
    const trigger = f.config.resourceStore.readTaskContext({ taskIds: ["caller-cancelled-worker"] }).taskTriggers?.[
      "caller-cancelled-worker"
    ];
    expect(trigger).toBeUndefined();
  } finally {
    spy.mockRestore();
    writer.close();
  }
});
