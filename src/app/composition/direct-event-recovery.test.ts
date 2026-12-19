import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type, defineApp } from "@may-agent/sdk/app";
import { DbWriter } from "../../lib/db-writer.js";
import { closeDb, getDb } from "../../lib/db/connection.js";
import { fakeTaskAttacher } from "../../../test/fixtures/task-attachment.js";
import { AppRegistry } from "../core/apps/registry.js";
import {
  EventBus,
  EVENT_DELIVERY_RESULT,
  EVENT_REDELIVERY_REQUIRED,
  EVENT_ROW_ID,
} from "../core/events/bus.js";
import { getAppEventAdmissionPlan } from "../core/state/app-event-admission-store.js";
import { startAppInboxRuntime, type AppInboxRuntime } from "./app-inbox-runtime.js";

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Event App-admission recovery did not complete");
    await Bun.sleep(5);
  }
}

function producer(root: string): EventBus {
  const bus = new EventBus();
  bus.setPersistenceSubscriber(new DbWriter(root).handler);
  return bus;
}

async function fixture(root: string) {
  const appDir = join(root, "evaluation.app");
  mkdirSync(appDir, { recursive: true });
  const definition = defineApp({
    id: "evaluation",
    version: 1,
    agent: "evaluator",
    inputSchema: Type.Object({
      kind: Type.Literal("message"),
      data: Type.Object({ message: Type.String() }),
    }),
    task: ({ id }) => ({
      kind: "desired",
      intent: { id: `work/${id}`, parentId: "root", outcome: "Review report", acceptance: ["Reviewed"] },
    }),
    tasks: {},
    subscriptions: [{
      id: "evaluation-report",
      event: "evaluation.task_report_published",
      toInput: () => ({ kind: "message", data: { message: "Review the retained evaluation report" } }),
    }],
  });
  const registry = new AppRegistry(async () => [{ appDir, definition }]);
  await registry.reload();
  return registry;
}

test("journal recovery yields between retained inputs instead of accumulating one blocking batch", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-event-recovery-turn-"));
  let runtime: AppInboxRuntime | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const registry = await fixture(root);
    const bus = producer(root);
    for (const id of [1, 2]) bus.emit({
      type: "evaluation.task_report_published", source: "fixture", owner: "app:evaluation",
      data: { report: `report-${id}`, idempotencyKey: `report-${id}` },
    } as any);
    const db = getDb(root);
    let timerRan = false;
    const observed: boolean[] = [];
    const redeliver = bus.redeliverPersisted.bind(bus);
    bus.redeliverPersisted = (event, eventId, route) => {
      if (event.type === "evaluation.task_report_published") {
        observed.push(timerRan);
        if (observed.length === 1) timer = setTimeout(() => { timerRan = true; }, 0);
      }
      return redeliver(event, eventId, route);
    };
    runtime = await startAppInboxRuntime({
      db, bus, registry, persistDir: root, schedulesEnabled: false, scanIntervalMs: 10_000,
      attachTask: fakeTaskAttacher(db, (input) => ({
        taskId: `work/${input.inboxInputId ?? input.inputId}`,
      })),
    });
    await until(() => observed.length === 2);
    expect(observed).toEqual([false, true]);
  } finally {
    runtime?.close();
    clearTimeout(timer);
    closeDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("an expired receipt after restart keeps pre-plan App admission recoverable without effect replay", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-expired-admission-"));
  let runtime: AppInboxRuntime | undefined;
  try {
    const event = producer(root).emit({
      type: "evaluation.task_report_published", source: "fixture", owner: "app:evaluation",
      data: { report: "retained", idempotencyKey: "retained-report" },
    });
    const eventId = event[EVENT_ROW_ID]!;
    closeDb(root);
    const db = getDb(root);
    const writer = new DbWriter(root, { housekeepingIntervalMs: 0 });
    writer.runHousekeeping(Date.now() + 300_000);
    expect(db.prepare("SELECT delivery_status, app_admission_pending FROM events WHERE id = ?").get(eventId))
      .toEqual({ delivery_status: "unhandled", app_admission_pending: 1 });
    expect(getAppEventAdmissionPlan(db, eventId)).toBeNull();

    const registry = await fixture(root);
    const bus = producer(root);
    bus.setDeliveryRecorder(writer.recordDelivery);
    let fanout = 0;
    bus.subscribe(() => { fanout++; });
    const attached: string[] = [];
    runtime = await startAppInboxRuntime({
      db, bus, registry, persistDir: root, schedulesEnabled: false, scanIntervalMs: 10_000,
      attachTask: fakeTaskAttacher(db, (input) => {
        const taskId = `work/${input.inboxInputId ?? input.inputId}`;
        attached.push(taskId);
        return { taskId };
      }),
    });
    await until(() => getAppEventAdmissionPlan(db, eventId)?.status === "completed");
    const originalInput = db.prepare("SELECT id, origin_event_id FROM app_inbox_items").get();
    expect(originalInput).toMatchObject({ origin_event_id: eventId });
    expect(attached).toHaveLength(1);
    expect(fanout).toBe(0);
    expect(db.prepare("SELECT delivery_status, app_admission_pending FROM events WHERE id = ?").get(eventId))
      .toEqual({ delivery_status: "accepted", app_admission_pending: 0 });
    bus.emit({ type: event.type, source: event.source, owner: event.owner, data: event.data });
    expect(db.prepare("SELECT id, origin_event_id FROM app_inbox_items").all()).toEqual([originalInput]);
    expect(attached).toHaveLength(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM execution_usage").get()).toEqual({ n: 0 });
  } finally {
    runtime?.close();
    closeDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovers a report saved before its first App plan, independent of global delivery status", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-event-app-outbox-"));
  let runtime: AppInboxRuntime | undefined;
  try {
    const registry = await fixture(root);
    const event = producer(root).emit({
      type: "evaluation.task_report_published",
      source: "worker:evaluation",
      owner: "agent:evaluator",
      data: { taskId: "review/example", report: "retained", idempotencyKey: "evaluation-report:review/example" },
    } as any);
    const eventId = event[EVENT_ROW_ID]!;
    let db = getDb(root);
    expect(db.prepare("SELECT app_admission_pending FROM events WHERE id = ?").get(eventId)).toEqual({
      app_admission_pending: 1,
    });
    expect(getAppEventAdmissionPlan(db, eventId)).toBeNull();
    // A worker can accept the Event through an unrelated durable route before
    // parent relay. Its global receipt must not discharge the independent App
    // admission obligation.
    new DbWriter(root).recordDelivery(event, {
      accepted: true,
      by: "unrelated-durable-route",
      route: "direct",
      note: "worker route accepted before parent relay",
    });
    expect(db.prepare(`SELECT delivery_status, accepted_by, app_admission_pending
      FROM events WHERE id = ?`).get(eventId)).toEqual({
      delivery_status: "accepted",
      accepted_by: "unrelated-durable-route",
      app_admission_pending: 1,
    });
    closeDb(root);

    db = getDb(root);
    const bus = producer(root);
    const writer = new DbWriter(root);
    bus.setDeliveryRecorder(writer.recordDelivery);
    // Hold the real WAL writer slot from a second process. The App route must
    // retain the marker across this boundary and complete after the lock is
    // released; a mocked exec() would not exercise SQLite's contention path.
    const lockHolder = Bun.spawn(
      [
        "bun",
        "-e",
        `import { Database } from "bun:sqlite";
         const db = new Database(process.argv[1]);
         db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
         console.log("locked");
         await Bun.stdin.text();
         db.exec("COMMIT");
         db.close();`,
        join(root, "may.db"),
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    try {
      const lockOutput = lockHolder.stdout.getReader();
      expect(new TextDecoder().decode((await lockOutput.read()).value)).toContain("locked");
      runtime = await startAppInboxRuntime({
        db,
        bus,
        registry,
        persistDir: root,
        schedulesEnabled: false,
        scanIntervalMs: 10_000,
        attachTask: fakeTaskAttacher(db, (input) => {
          return { taskId: `work/${input.inboxInputId ?? input.inputId}` };
        }),
      });
      // Invoke the same production durable route while the child still owns
      // the writer slot. No fixed delay can let this assertion run post-lock.
      const lockedAttempt = bus.redeliverPersisted(event, eventId, "app-inbox-route");
      expect(lockedAttempt[EVENT_DELIVERY_RESULT]).toBeUndefined();
      expect(getAppEventAdmissionPlan(db, eventId)).toBeNull();
      expect(db.prepare("SELECT app_admission_pending FROM events WHERE id = ?").get(eventId)).toEqual({
        app_admission_pending: 1,
      });
    } finally {
      lockHolder.stdin.end();
      const exitCode = await Promise.race([
        lockHolder.exited,
        Bun.sleep(2_000).then(() => -1),
      ]);
      if (exitCode === -1) lockHolder.kill();
      expect(exitCode).toBe(0);
    }
    runtime.close();
    runtime = await startAppInboxRuntime({
      db,
      bus,
      registry,
      persistDir: root,
      schedulesEnabled: false,
      scanIntervalMs: 10_000,
      attachTask: fakeTaskAttacher(db, (input) => {
        return { taskId: `work/${input.inboxInputId ?? input.inputId}` };
      }),
    });
    await until(() => db.prepare("SELECT app_admission_pending FROM events WHERE id = ?").get(eventId)?.app_admission_pending === 0);
    await until(() => db.prepare("SELECT COUNT(*) AS count FROM app_inbox_items").get()?.count === 1);
    expect(db.prepare("SELECT origin_event_id FROM app_inbox_items").all()).toEqual([{ origin_event_id: eventId }]);
    await until(() => getAppEventAdmissionPlan(db, eventId)?.status === "completed");

    // Lost acknowledgement can expose the marker again. The saved plan and
    // stable inbox identity make the repeated transport consequentially inert.
    db.prepare("UPDATE events SET app_admission_pending = 1 WHERE id = ?").run(eventId);
    runtime.close();
    runtime = await startAppInboxRuntime({
      db,
      bus,
      registry,
      persistDir: root,
      schedulesEnabled: false,
      scanIntervalMs: 10_000,
      attachTask: fakeTaskAttacher(db, (input) => {
        return { taskId: `work/${input.inboxInputId ?? input.inputId}` };
      }),
    });
    await until(() => db.prepare("SELECT app_admission_pending FROM events WHERE id = ?").get(eventId)?.app_admission_pending === 0);
    expect(db.prepare("SELECT COUNT(*) AS count FROM app_inbox_items").get()).toEqual({ count: 1 });

    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM events INDEXED BY idx_events_app_admission_pending
      WHERE app_admission_pending = 1 AND id > ? ORDER BY id LIMIT ?`).all(0, 64) as Array<{ detail?: string }>;
    expect(plan.some(({ detail }) => detail?.includes("idx_events_app_admission_pending"))).toBe(true);
  } finally {
    runtime?.close();
    closeDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("an idempotent duplicate still runs App admission when another route accepted the Event", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-event-duplicate-app-route-"));
  let runtime: AppInboxRuntime | undefined;
  try {
    const registry = await fixture(root);
    const input = {
      type: "evaluation.task_report_published",
      source: "worker:evaluation",
      owner: "agent:evaluator",
      data: { taskId: "review/duplicate", report: "retained", idempotencyKey: "evaluation-report:review/duplicate" },
    } as any;
    const first = producer(root).emit(input);
    const eventId = first[EVENT_ROW_ID]!;
    const db = getDb(root);
    new DbWriter(root).recordDelivery(first, { accepted: true, by: "unrelated-route", route: "direct" });

    const bus = producer(root);
    bus.setDeliveryRecorder(new DbWriter(root).recordDelivery);
    runtime = await startAppInboxRuntime({
      db, bus, registry, persistDir: root, schedulesEnabled: false, deferStart: true,
      attachTask: fakeTaskAttacher(db, (current) => ({ taskId: `work/${current.inboxInputId ?? current.inputId}` })),
    });
    const duplicateInput = { ...input, data: { ...input.data } };
    // Producer recovery may already carry a non-configurable retry marker.
    // App-only duplicate routing must honor it rather than redefining it.
    Object.defineProperty(duplicateInput, EVENT_REDELIVERY_REQUIRED, { value: true });
    const duplicate = bus.emit(duplicateInput);
    expect(duplicate[EVENT_ROW_ID]).toBe(eventId);
    await until(() => db.prepare("SELECT app_admission_pending FROM events WHERE id = ?").get(eventId)?.app_admission_pending === 0);
    await until(() => db.prepare("SELECT COUNT(*) AS count FROM app_inbox_items").get()?.count === 1);
    expect(db.prepare("SELECT origin_event_id FROM app_inbox_items").all()).toEqual([{ origin_event_id: eventId }]);
  } finally {
    runtime?.close();
    closeDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("first successful admission after a pre-plan failure uses registry N+1 and retains authored identities", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-event-current-routing-"));
  let runtime: AppInboxRuntime | undefined;
  try {
    const event = producer(root).emit({
      type: "probe.changed",
      source: "worker:probe",
      owner: "agent:probe",
      target: { appId: "current", channel: "retained-target" },
      data: { value: "retained" },
    } as any);
    const eventId = event[EVENT_ROW_ID]!;
    closeDb(root);
    const db = getDb(root);
    const authored = db.prepare("SELECT source, owner, data, envelope_json FROM events WHERE id = ?").get(eventId);
    const appDir = join(root, "current.app");
    mkdirSync(appDir, { recursive: true });
    let registryVersion = "N";
    const registry = new AppRegistry(async () => [{
      appDir,
      definition: defineApp({
        id: "current",
        version: 1,
        agent: "current",
        inputSchema: Type.Object({
          kind: Type.Literal("message"),
          data: Type.Object({ value: Type.String(), target: Type.String() }),
        }),
        task: ({ id }) => ({
          kind: "desired",
          intent: { id: `work/${id}`, parentId: "root", outcome: "Review current route", acceptance: ["Reviewed"] },
        }),
        tasks: {},
        subscriptions: [{
          id: `route-${registryVersion}`,
          event: "probe.changed",
          toInput: (current) => ({
            kind: "message",
            data: { value: `${registryVersion}:${current.data.value}`, target: String(current.target?.channel) },
          }),
        }],
      }),
    }]);
    await registry.reload();
    const generationN = registry.snapshot().generation;
    const bus = producer(root);
    const writer = new DbWriter(root);
    bus.setDeliveryRecorder(writer.recordDelivery);

    const lockHolder = Bun.spawn(
      [
        "bun",
        "-e",
        `import { Database } from "bun:sqlite";
         const db = new Database(process.argv[1]);
         db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
         console.log("locked");
         await Bun.stdin.text();
         db.exec("COMMIT");
         db.close();`,
        join(root, "may.db"),
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    try {
      const lockOutput = lockHolder.stdout.getReader();
      expect(new TextDecoder().decode((await lockOutput.read()).value)).toContain("locked");
      runtime = await startAppInboxRuntime({
        db,
        bus,
        registry,
        persistDir: root,
        schedulesEnabled: false,
        scanIntervalMs: 10_000,
        attachTask: fakeTaskAttacher(db, (input) => ({ taskId: `work/${input.inboxInputId ?? input.inputId}` })),
      });
      expect(bus.redeliverPersisted(event, eventId, "app-inbox-route")[EVENT_DELIVERY_RESULT]).toBeUndefined();
      expect(getAppEventAdmissionPlan(db, eventId)).toBeNull();
      expect(db.prepare("SELECT app_admission_pending FROM events WHERE id = ?").get(eventId)).toEqual({
        app_admission_pending: 1,
      });
    } finally {
      runtime?.close();
      lockHolder.stdin.end();
      const exitCode = await Promise.race([
        lockHolder.exited,
        Bun.sleep(2_000).then(() => -1),
      ]);
      if (exitCode === -1) lockHolder.kill();
      const stderr = await new Response(lockHolder.stderr).text();
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    }

    runtime.close();
    registryVersion = "N+1";
    await registry.reload();
    expect(registry.snapshot().generation).toBeGreaterThan(generationN);
    runtime = await startAppInboxRuntime({
      db,
      bus,
      registry,
      persistDir: root,
      schedulesEnabled: false,
      scanIntervalMs: 10_000,
      attachTask: fakeTaskAttacher(db, (input) => ({ taskId: `work/${input.inboxInputId ?? input.inputId}` })),
    });
    await until(() => db.prepare("SELECT app_admission_pending FROM events WHERE id = ?").get(eventId)?.app_admission_pending === 0);
    await until(() => db.prepare("SELECT COUNT(*) AS count FROM app_inbox_items").get()?.count === 1);
    expect(getAppEventAdmissionPlan(db, eventId)).toMatchObject({
      registryGeneration: registry.snapshot().generation,
      commands: [expect.objectContaining({ routeId: "route-N+1" })],
    });
    expect(db.prepare("SELECT source, owner, data, envelope_json FROM events WHERE id = ?").get(eventId)).toEqual(authored);
    expect(db.prepare("SELECT origin_event_id, input_kind, input_data FROM app_inbox_items").get()).toEqual({
      origin_event_id: eventId,
      input_kind: "message",
      input_data: JSON.stringify({ value: "N+1:retained", target: "retained-target" }),
    });
  } finally {
    runtime?.close();
    closeDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-plan marker recovery preserves an exact Task target and Event envelope identity", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-event-exact-task-recovery-"));
  let runtime: AppInboxRuntime | undefined;
  try {
    const event = producer(root).emit({
      type: "project.task.tick",
      source: "app:producer",
      owner: "agent:producer",
      target: { appId: "evaluation", taskId: "exact/task-7" },
      data: { reason: "retained exact wake" },
    } as any);
    const eventId = event[EVENT_ROW_ID]!;
    closeDb(root);
    const db = getDb(root);
    const authored = db.prepare("SELECT source, owner, data, envelope_json FROM events WHERE id = ?").get(eventId);
    const registry = await fixture(root);
    const admissions: Array<Record<string, unknown>> = [];
    const bus = producer(root);
    bus.setDeliveryRecorder(new DbWriter(root).recordDelivery);
    runtime = await startAppInboxRuntime({
      db,
      bus,
      registry,
      persistDir: root,
      schedulesEnabled: false,
      scanIntervalMs: 10_000,
      previewTaskEvent: ({ targetedTaskId }) => {
        expect(targetedTaskId).toBe("exact/task-7");
        return [];
      },
      admitTaskEvent: (input) => {
        admissions.push(input as unknown as Record<string, unknown>);
        return { accepted: true, by: "exact-task-fixture", route: "direct" };
      },
    });
    await until(() => admissions.length === 1);
    expect(admissions[0]).toMatchObject({
      appId: "evaluation",
      targetedTaskId: "exact/task-7",
      conditionTaskIds: [],
      intent: null,
      event: {
        type: "project.task.tick",
        source: "app:producer",
        owner: "agent:producer",
        target: { appId: "evaluation", taskId: "exact/task-7" },
        data: { reason: "retained exact wake" },
      },
    });
    expect((admissions[0]?.event as any)[EVENT_ROW_ID]).toBe(eventId);
    expect(getAppEventAdmissionPlan(db, eventId)).toMatchObject({
      status: "completed",
      commands: [expect.objectContaining({ kind: "exact-task", targetedTaskId: "exact/task-7" })],
    });
    expect(db.prepare("SELECT source, owner, data, envelope_json FROM events WHERE id = ?").get(eventId)).toEqual(authored);
    expect(db.prepare("SELECT COUNT(*) AS n FROM app_inbox_items").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM execution_usage").get()).toEqual({ n: 0 });
  } finally {
    runtime?.close();
    closeDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-plan marker recovery preserves exact Condition wake identities without inbox or model work", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-event-condition-recovery-"));
  let runtime: AppInboxRuntime | undefined;
  try {
    const event = producer(root).emit({
      type: "provider.changed",
      source: "app:provider",
      owner: "app:evaluation",
      data: { subject: "credential:example", revision: 4 },
    } as any);
    const eventId = event[EVENT_ROW_ID]!;
    closeDb(root);
    const db = getDb(root);
    const authored = db.prepare("SELECT source, owner, data, envelope_json FROM events WHERE id = ?").get(eventId);
    const registry = await fixture(root);
    const admissions: Array<Record<string, unknown>> = [];
    const bus = producer(root);
    bus.setDeliveryRecorder(new DbWriter(root).recordDelivery);
    runtime = await startAppInboxRuntime({
      db,
      bus,
      registry,
      persistDir: root,
      schedulesEnabled: false,
      scanIntervalMs: 10_000,
      previewTaskEventRoutes: ({ event: current }) => {
        expect(current).toMatchObject({
          type: "provider.changed",
          source: "app:provider",
          owner: "app:evaluation",
          data: { subject: "credential:example", revision: 4 },
        });
        expect((current as any)[EVENT_ROW_ID]).toBe(eventId);
        return [{ appId: "evaluation", taskIds: ["waiting/b", "waiting/a"] }];
      },
      admitTaskEvent: (input) => {
        admissions.push(input as unknown as Record<string, unknown>);
        return { accepted: true, by: "condition-fixture", route: "direct" };
      },
    });
    await until(() => admissions.length === 1);
    expect(admissions[0]).toMatchObject({
      appId: "evaluation",
      conditionTaskIds: ["waiting/a", "waiting/b"],
      intent: null,
      event: {
        type: "provider.changed",
        source: "app:provider",
        owner: "app:evaluation",
        data: { subject: "credential:example", revision: 4 },
      },
    });
    expect((admissions[0]?.event as any)[EVENT_ROW_ID]).toBe(eventId);
    expect(getAppEventAdmissionPlan(db, eventId)).toMatchObject({
      status: "completed",
      commands: [expect.objectContaining({ kind: "task", conditionTaskIds: ["waiting/a", "waiting/b"] })],
    });
    expect(db.prepare("SELECT source, owner, data, envelope_json FROM events WHERE id = ?").get(eventId)).toEqual(authored);
    expect(db.prepare("SELECT COUNT(*) AS n FROM app_inbox_items").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM execution_usage").get()).toEqual({ n: 0 });
  } finally {
    runtime?.close();
    closeDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("observation-only marker recovery acknowledges inspected no-work without Task, inbox, or model work", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-event-observation-no-work-"));
  let runtime: AppInboxRuntime | undefined;
  try {
    const event = producer(root).emit({
      type: "probe.observed",
      source: "app:probe:observer:status",
      owner: "app:observer",
      data: { state: "unchanged" },
    } as any);
    const eventId = event[EVENT_ROW_ID]!;
    closeDb(root);
    const db = getDb(root);
    const appDir = join(root, "observer.app");
    mkdirSync(appDir, { recursive: true });
    const registry = new AppRegistry(async () => [{
      appDir,
      definition: defineApp({
        id: "observer",
        version: 1,
        agent: "observer",
        inputSchema: Type.Object({}),
        tasks: {},
        observations: ["probe.observed"],
      }),
    }]);
    await registry.reload();
    let taskAdmissions = 0;
    const bus = producer(root);
    bus.setDeliveryRecorder(new DbWriter(root).recordDelivery);
    runtime = await startAppInboxRuntime({
      db,
      bus,
      registry,
      persistDir: root,
      schedulesEnabled: false,
      scanIntervalMs: 10_000,
      previewTaskEventRoutes: () => [],
      admitTaskEvent: () => {
        taskAdmissions += 1;
        return { accepted: true, by: "unexpected", route: "direct" };
      },
    });
    await until(() => db.prepare("SELECT app_admission_pending FROM events WHERE id = ?").get(eventId)?.app_admission_pending === 0);
    expect(getAppEventAdmissionPlan(db, eventId)).toBeNull();
    expect(taskAdmissions).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM app_tasks WHERE task_id != 'root'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM app_inbox_items").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM execution_usage").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT delivery_status, delivery_route, accepted_by FROM events WHERE id = ?").get(eventId)).toEqual({
      delivery_status: "accepted",
      delivery_route: "noop",
      accepted_by: "app-runtime:observations:observer",
    });
  } finally {
    runtime?.close();
    closeDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("marker recovery revisits older failures despite sustained higher-ID inflow", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-event-fair-recovery-"));
  let runtime: AppInboxRuntime | undefined;
  try {
    const registry = await fixture(root);
    const ingress = producer(root);
    for (let id = 1; id <= 80; id += 1) {
      ingress.emit({ type: "probe.unhandled", source: "fixture", owner: "fixture", data: { id } } as any);
    }
    const db = getDb(root);
    const bus = producer(root);
    const recovered: number[] = [];
    bus.redeliverPersisted = ((event: any, eventId: number) => {
      recovered.push(eventId);
      return event;
    }) as typeof bus.redeliverPersisted;
    let clock = 1_000_000;
    runtime = await startAppInboxRuntime({
      db, bus, registry, persistDir: root, schedulesEnabled: false, scanIntervalMs: 60_000, now: () => clock,
    });
    await until(() => recovered.length === 16);

    for (let scan = 1; scan <= 6; scan += 1) {
      for (let offset = 0; offset < 16; offset += 1) {
        ingress.emit({ type: "probe.unhandled", source: "fixture", owner: "fixture", data: { scan, offset } } as any);
      }
      clock += 60_001;
      runtime.scanNow();
      if (scan <= 4 || scan === 6) await until(() => recovered.length === 16 * (scan + (scan === 6 ? 0 : 1)));
      else await Bun.sleep(20);
    }
    expect(recovered.filter((eventId) => eventId === 1)).toHaveLength(2);
    const queryPlan = db.prepare(`EXPLAIN QUERY PLAN SELECT id
      FROM events INDEXED BY idx_events_app_admission_pending
      WHERE app_admission_pending = 1 AND id > ? AND id <= ? ORDER BY id LIMIT ?`).all(0, 80, 64) as Array<{ detail?: string }>;
    expect(queryPlan.some(({ detail }) => detail?.includes("idx_events_app_admission_pending"))).toBe(true);
  } finally {
    runtime?.close();
    closeDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("marker recovery acknowledges a Stop control without repeating it", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-event-control-outbox-"));
  let runtime: AppInboxRuntime | undefined;
  try {
    const registry = await fixture(root);
    const event = producer(root).emit({
      type: "conversation.turn.stop.requested",
      source: "control-socket",
      owner: "app:evaluation",
      data: { appId: "evaluation", conversationId: "evaluation:primary", turnId: "turn-1", expectedRevision: 1 },
    } as any);
    const eventId = event[EVENT_ROW_ID]!;
    const db = getDb(root);
    let stops = 0;
    runtime = await startAppInboxRuntime({
      db,
      bus: producer(root),
      registry,
      persistDir: root,
      schedulesEnabled: false,
      scanIntervalMs: 10_000,
      stopConversationTurn: () => { stops += 1; return { stopped: true }; },
    });
    await until(() => db.prepare("SELECT app_admission_pending FROM events WHERE id = ?").get(eventId)?.app_admission_pending === 0);
    expect(stops).toBe(0);
    expect(getAppEventAdmissionPlan(db, eventId)).toBeNull();
  } finally {
    runtime?.close();
    closeDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("no-work lifecycle event under WAL contention emits zero subscriber.failed and clears via journal recovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-event-nowork-contention-"));
  let runtime: AppInboxRuntime | undefined;
  let db: ReturnType<typeof getDb> | undefined;
  try {
    const registry = await fixture(root);
    const ingress = producer(root);
    const passiveEvent = ingress.emit({
      type: "workflow.completed",
      source: "workflow:test",
      owner: "agent:may",
      data: { workflowRunId: "wf_contended_1", workflow: "test", status: "done" },
    } as any);
    const passiveEventId = passiveEvent[EVENT_ROW_ID]!;
    const ordinaryNoWorkEvent = ingress.emit({
      type: "probe.unmatched",
      source: "fixture",
      owner: "fixture",
      data: { note: "no-work-under-lock" },
    } as any);
    const ordinaryEventId = ordinaryNoWorkEvent[EVENT_ROW_ID]!;

    db = getDb(root);
    const bus = producer(root);
    const writer = new DbWriter(root);
    const rejectedDeliveries: Array<{ eventId: number; note: string }> = [];
    bus.setDeliveryRecorder((event, outcome) => {
      const id = (event as { [EVENT_ROW_ID]?: number })[EVENT_ROW_ID];
      if (!outcome.accepted && (id === passiveEventId || id === ordinaryEventId)) {
        rejectedDeliveries.push({ eventId: id, note: outcome.note });
      }
      writer.recordDelivery(event, outcome);
    });
    const subscriberFailures: Array<Record<string, unknown>> = [];
    bus.subscribe((event) => {
      if (event.type === "subscriber.failed") subscriberFailures.push(event.data as Record<string, unknown>);
    });

    const lockHolder = Bun.spawn(
      [
        "bun",
        "-e",
        `import { Database } from "bun:sqlite";
         const db = new Database(process.argv[1]);
         db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
         console.log("locked");
         await Bun.stdin.text();
         db.exec("COMMIT");
         db.close();`,
        join(root, "may.db"),
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    try {
      const lockOutput = lockHolder.stdout.getReader();
      expect(new TextDecoder().decode((await lockOutput.read()).value)).toContain("locked");
      runtime = await startAppInboxRuntime({
        db,
        bus,
        registry,
        persistDir: root,
        schedulesEnabled: false,
        scanIntervalMs: 10_000,
      });

      bus.redeliverPersisted(passiveEvent, passiveEventId, "app-inbox-route");
      bus.redeliverPersisted(ordinaryNoWorkEvent, ordinaryEventId, "app-inbox-route");

      expect(rejectedDeliveries).toEqual([]);
      expect(subscriberFailures).toEqual([]);
      expect(
        db.prepare("SELECT app_admission_pending FROM events WHERE id = ?").get(passiveEventId),
      ).toEqual({ app_admission_pending: 1 });
      expect(
        db.prepare("SELECT app_admission_pending FROM events WHERE id = ?").get(ordinaryEventId),
      ).toEqual({ app_admission_pending: 1 });
    } finally {
      runtime?.close();
      lockHolder.stdin.end();
      const exitCode = await Promise.race([
        lockHolder.exited,
        Bun.sleep(2_000).then(() => -1),
      ]);
      if (exitCode === -1) lockHolder.kill();
      expect(exitCode).toBe(0);
    }

    // After lock release, existing journal recovery clears both markers cleanly.
    runtime = await startAppInboxRuntime({
      db,
      bus,
      registry,
      persistDir: root,
      schedulesEnabled: false,
      scanIntervalMs: 10_000,
    });
    await until(
      () =>
        db!.prepare("SELECT app_admission_pending FROM events WHERE id = ?").get(passiveEventId)
          ?.app_admission_pending === 0 &&
        db!.prepare("SELECT app_admission_pending FROM events WHERE id = ?").get(ordinaryEventId)
          ?.app_admission_pending === 0,
    );
    expect(rejectedDeliveries).toEqual([]);
    expect(subscriberFailures).toEqual([]);
    expect(getAppEventAdmissionPlan(db, passiveEventId)).toBeNull();
    expect(getAppEventAdmissionPlan(db, ordinaryEventId)).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS count FROM app_inbox_items").get()).toEqual({ count: 0 });
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM events WHERE event_type = 'subscriber.failed'").get(),
    ).toEqual({ count: 0 });
  } finally {
    runtime?.close();
    closeDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("genuine non-contention delivery failure on no-work ack is not masked (including passive events with DbWriter attached)", async () => {
  const root = mkdtempSync(join(tmpdir(), "may-event-nowork-nonbusy-"));
  let runtime: AppInboxRuntime | undefined;
  try {
    const registry = await fixture(root);
    const ingress = producer(root);
    const passiveEvent = ingress.emit({
      type: "workflow.completed",
      source: "workflow:test",
      owner: "agent:may",
      data: { workflowRunId: "wf_nonbusy_1", workflow: "test", status: "done" },
    } as any);
    const passiveEventId = passiveEvent[EVENT_ROW_ID]!;
    const ordinaryEvent = ingress.emit({
      type: "probe.unmatched",
      source: "fixture",
      owner: "fixture",
      data: { note: "non-busy-db-error" },
    } as any);
    const ordinaryEventId = ordinaryEvent[EVENT_ROW_ID]!;

    const db = getDb(root);
    const bus = producer(root);
    const writer = new DbWriter(root);
    bus.setDeliveryRecorder(writer.recordDelivery);
    const subscriberFailures: Array<Record<string, unknown>> = [];
    bus.subscribe((ev) => {
      if (ev.type === "subscriber.failed") subscriberFailures.push(ev.data as Record<string, unknown>);
    });
    db.exec(`
      CREATE TRIGGER fail_app_admission_ack
      BEFORE UPDATE OF app_admission_pending ON events
      WHEN NEW.app_admission_pending = 0 AND OLD.id IN (${passiveEventId}, ${ordinaryEventId})
      BEGIN
        SELECT RAISE(ABORT, 'SQLITE_CORRUPT: simulated non-busy ack fault');
      END;
    `);
    runtime = await startAppInboxRuntime({
      db,
      bus,
      registry,
      persistDir: root,
      schedulesEnabled: false,
      scanIntervalMs: 10_000,
    });
    bus.redeliverPersisted(passiveEvent, passiveEventId, "app-inbox-route");
    bus.redeliverPersisted(ordinaryEvent, ordinaryEventId, "app-inbox-route");
    const hasFailure = (originalEventType: string) =>
      subscriberFailures.some(
        (failure) =>
          failure.originalEventType === originalEventType &&
          failure.subscriberPriority === "first" &&
          String(failure.error ?? "").includes("SQLITE_CORRUPT"),
      );
    await until(() => hasFailure("workflow.completed") && hasFailure("probe.unmatched"));
    expect(hasFailure("workflow.completed")).toBe(true);
    expect(hasFailure("probe.unmatched")).toBe(true);
    expect(db.prepare("SELECT app_admission_pending FROM events WHERE id = ?").get(passiveEventId)).toEqual({
      app_admission_pending: 1,
    });
    expect(db.prepare("SELECT app_admission_pending FROM events WHERE id = ?").get(ordinaryEventId)).toEqual({
      app_admission_pending: 1,
    });
  } finally {
    runtime?.close();
    closeDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});
