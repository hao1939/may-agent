import { describe, expect, it } from "bun:test";
import { openDatabase } from "../db.js";
import { applyDbSchema } from "./schema.js";

describe("canonical database schema", () => {
  it("backfills changed_at only when adding the column to a legacy App inbox", () => {
    const underlying = openDatabase(":memory:");
    const executedSql: string[] = [];
    const db = {
      exec(sql: string) {
        executedSql.push(sql);
        return underlying.exec(sql);
      },
      prepare: (sql: string) => underlying.prepare(sql),
      run: (sql: string, params?: unknown[]) => underlying.run(sql, params),
      close: () => underlying.close(),
    };
    try {
      applyDbSchema(db);
      underlying.exec("ALTER TABLE app_inbox_items DROP COLUMN changed_at");
      underlying.exec(`INSERT INTO app_inbox_items (
        id, app_id, source_kind, source_id, input_kind, input_data, created_at, updated_at, completed_at
      ) VALUES ('legacy', 'sample', 'app', 'source', 'message', '{}', 100, 200, 300)`);
      executedSql.length = 0;

      applyDbSchema(db);
      expect(underlying.prepare("SELECT changed_at FROM app_inbox_items WHERE id = 'legacy'").get()).toEqual({
        changed_at: 300,
      });
      expect(executedSql.filter((sql) => sql.includes("UPDATE app_inbox_items\n      SET changed_at"))).toHaveLength(1);

      executedSql.length = 0;
      const preparedSql: string[] = [];
      const trackedDb: typeof db = {
        ...db,
        prepare(sql: string) {
          preparedSql.push(sql);
          return underlying.prepare(sql);
        },
      };
      applyDbSchema(trackedDb);
      expect(executedSql.some((sql) => sql.includes("SET changed_at = COALESCE"))).toBe(false);
      expect(preparedSql.filter((sql) => sql.includes("PRAGMA table_info(events)"))).toHaveLength(1);
      expect(preparedSql.filter((sql) => sql.includes("PRAGMA table_info(app_inbox_items)"))).toHaveLength(1);
      expect(preparedSql.filter((sql) => sql.includes("PRAGMA table_info(sessions)"))).toHaveLength(1);
      expect(preparedSql.filter((sql) => sql.includes("PRAGMA table_info(workflow_runs)"))).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("adds observation intent without guessing historical intent or changing delivery evidence", () => {
    const db = openDatabase(":memory:");
    try {
      applyDbSchema(db);
      db.exec("ALTER TABLE events DROP COLUMN record_only");
      db.exec(`INSERT INTO events (event_type, data, timestamp, delivery_status, delivery_note)
        VALUES ('fixture.observed', '{}', 1, 'unhandled', 'original failure')`);
      applyDbSchema(db);
      applyDbSchema(db);
      expect(db.prepare("SELECT record_only, delivery_status, delivery_note FROM events").get())
        .toEqual({ record_only: 0, delivery_status: "unhandled", delivery_note: "original failure" });
    } finally {
      db.close();
    }
  });
  it("adds the exact-input generation fence without guessing a fence for retained input", () => {
    const db = openDatabase(":memory:");
    try {
      applyDbSchema(db);
      db.exec("ALTER TABLE app_inbox_items DROP COLUMN target_task_generation");
      db.exec(`INSERT INTO app_inbox_items (id, app_id, target_task_id, source_kind, source_id, input_kind, input_data, created_at, updated_at)
        VALUES ('retained', 'sample', 'work', 'human', 'operator', 'message', '{}', 100, 100)`);
      applyDbSchema(db);
      applyDbSchema(db);
      expect(db.prepare("SELECT target_task_id, target_task_generation, input_data FROM app_inbox_items WHERE id = 'retained'").get())
        .toEqual({ target_task_id: "work", target_task_generation: null, input_data: "{}" });
    } finally { db.close(); }
  });

  it("upgrades retained Tasks once without resetting later model reservations", () => {
    const db = openDatabase(":memory:");
    try {
      applyDbSchema(db);
      db.exec(`ALTER TABLE app_tasks DROP COLUMN model_calls;
        INSERT INTO app_tasks (app_id, task_id, generation, resource_version, observed_generation, phase,
          lane, changed, ready, updated_at, resource_json) VALUES ('sample','work',1,1,1,'waiting','normal',0,0,0,'{}')`);
      applyDbSchema(db);
      expect(db.prepare("SELECT model_calls FROM app_tasks").get()).toEqual({ model_calls: 0 });
      db.exec("UPDATE app_tasks SET model_calls = 45");
      applyDbSchema(db);
      expect(db.prepare("SELECT model_calls FROM app_tasks").get()).toEqual({ model_calls: 45 });
    } finally { db.close(); }
  });

  it("extends the deployed finish-time index once, preserving its existing reader prefix", () => {
    const db = openDatabase(":memory:");
    try {
      applyDbSchema(db);
      db.exec(`DROP INDEX idx_app_task_attempts_finished_ms;
        CREATE INDEX idx_app_task_attempts_finished_ms ON app_task_attempts(
          CAST(unixepoch(json_extract(attempt_json, '$.finishedAt'), 'subsec') * 1000 AS INTEGER),
          app_id, task_id, state, started_at
        ) WHERE state IN ('completed', 'failed', 'interrupted')`);
      db.exec(`INSERT INTO app_task_attempts
        (app_id, attempt_id, task_id, task_generation, state, started_at, attempt_json)
        VALUES ('sample', 'a', 't', 1, 'completed', 0,
          '{"finishedAt":"2026-01-01T00:00:00Z","acceptedResult":{"state":"converged"}}')`);
      applyDbSchema(db);
      const columns = db.prepare("PRAGMA index_info(idx_app_task_attempts_finished_ms)").all() as Array<{ name: string | null }>;
      expect(columns.map(({ name }) => name)).toEqual([
        null, "app_id", "task_id", "state", "started_at", "accepted_result_state",
      ]);
      const index = db.prepare("SELECT rootpage, sql FROM sqlite_master WHERE name = 'idx_app_task_attempts_finished_ms'").get();
      const executedSql: string[] = [];
      applyDbSchema({ ...db, exec(sql) { executedSql.push(sql); db.exec(sql); } });
      expect(executedSql.some((sql) => sql.includes("DROP INDEX idx_app_task_attempts_finished_ms"))).toBe(false);
      expect(db.prepare("SELECT rootpage, sql FROM sqlite_master WHERE name = 'idx_app_task_attempts_finished_ms'").get()).toEqual(index);
      expect(db.prepare("SELECT accepted_result_state FROM app_task_attempts").get()).toEqual({ accepted_result_state: "converged" });
    } finally { db.close(); }
  });

  it("creates the complete schema idempotently without migration state", () => {
    const db = openDatabase(":memory:");
    try {
      expect(() => applyDbSchema(db)).not.toThrow();
      expect(() => applyDbSchema(db)).not.toThrow();

      const columns = db.prepare("PRAGMA table_info(events)").all() as Array<{ name: string }>;
      const indexes = db.prepare("PRAGMA index_list(events)").all() as Array<{ name: string }>;
      const trigger = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_events_referential_retention'")
        .get() as { sql: string };

      expect(columns.some(({ name }) => name === "session_id")).toBe(true);
      expect(columns.some(({ name }) => name === "delivery_status")).toBe(true);
      expect(columns.some(({ name }) => name === "idempotency_key")).toBe(true);
      expect(columns.some(({ name }) => name === "idempotency_scope")).toBe(true);
      expect(columns.some(({ name }) => name === "idempotency_hash")).toBe(true);
      expect(columns.some(({ name }) => name === "ingress_source")).toBe(true);
      expect(columns.some(({ name }) => name === "handled_by")).toBe(false);
      expect(indexes.some(({ name }) => name === "idx_events_session")).toBe(true);
      expect(indexes.some(({ name }) => name === "idx_events_task_executor_progress")).toBe(true);
      expect(indexes.some(({ name }) => name === "idx_events_idempotency")).toBe(true);
      expect(indexes.some(({ name }) => name === "idx_events_telegram_input")).toBe(true);
      const sessionIndexes = db.prepare("PRAGMA index_list(sessions)").all() as Array<{ name: string }>;
      const sessionColumns = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
      const workflowIndexes = db.prepare("PRAGMA index_list(workflow_runs)").all() as Array<{ name: string }>;
      const workflowColumns = db.prepare("PRAGMA table_info(workflow_runs)").all() as Array<{ name: string }>;
      const inboxColumns = db.prepare("PRAGMA table_info(app_inbox_items)").all() as Array<{ name: string }>;
      const inboxIndexes = db.prepare("PRAGMA index_list(app_inbox_items)").all() as Array<{ name: string; partial: number }>;
      const admissionPlanColumns = db.prepare("PRAGMA table_info(app_event_admission_plans)").all() as Array<{
        name: string;
      }>;
      const admissionCommandColumns = db.prepare("PRAGMA table_info(app_event_admission_commands)").all() as Array<{
        name: string;
      }>;
      const conditionRouteIndexes = db.prepare("PRAGMA index_list(app_task_condition_routes)").all() as Array<{
        name: string;
      }>;
      const executionUsageIndexes = db.prepare("PRAGMA index_list(execution_usage)").all() as Array<{ name: string }>;
      const attemptIndexes = db.prepare("PRAGMA index_list(app_task_attempts)").all() as Array<{ name: string }>;
      expect(executionUsageIndexes.some(({ name }) => name === "idx_execution_usage_app_started_pricing")).toBe(true);
      expect(attemptIndexes.some(({ name }) => name === "idx_app_task_attempts_non_workflow_started")).toBe(true);
      const conditionIndexes = db.prepare("PRAGMA index_list(app_task_conditions)").all() as Array<{ name: string }>;
      expect(sessionIndexes.some(({ name }) => name === "idx_sess_agent_started")).toBe(true);
      expect(sessionIndexes.some(({ name }) => name === "idx_sess_task_binding")).toBe(true);
      expect(sessionColumns.map(({ name }) => name)).toEqual(
        expect.arrayContaining(["app_id", "task_id", "task_generation", "attempt_id"]),
      );
      expect(sessionIndexes.some(({ name }) => name === "idx_sess_agent")).toBe(false);
      expect(workflowIndexes.some(({ name }) => name === "idx_wfr_project_started")).toBe(true);
      expect(workflowIndexes.some(({ name }) => name === "idx_wfr_task_binding")).toBe(true);
      expect(workflowColumns.map(({ name }) => name)).toEqual(
        expect.arrayContaining(["app_id", "task_id", "task_generation", "attempt_id"]),
      );
      expect(workflowIndexes.some(({ name }) => name === "idx_wfr_project")).toBe(false);
      expect(inboxColumns.some(({ name }) => name === "lease_generation")).toBe(true);
      expect(inboxColumns.some(({ name }) => name === "available_at")).toBe(true);
      expect(inboxColumns.some(({ name }) => name === "channel")).toBe(true);
      expect(inboxColumns.some(({ name }) => name === "channel_target_id")).toBe(true);
      expect(inboxColumns.some(({ name }) => name === "channel_thread_id")).toBe(true);
      expect(inboxColumns.some(({ name }) => name === "channel_message_id")).toBe(true);
      expect(inboxColumns.some(({ name }) => name === "reply_to_source_id")).toBe(true);
      expect(inboxColumns.some(({ name }) => name === "origin_event_id")).toBe(true);
      expect(inboxColumns.some(({ name }) => name === "topic_id")).toBe(true);
      expect(inboxColumns.some(({ name }) => name === "recovery_json")).toBe(true);
      expect(inboxIndexes.some(({ name }) => name === "idx_app_inbox_idempotency")).toBe(true);
      expect(inboxIndexes.some(({ name }) => name === "idx_app_inbox_origin_event")).toBe(true);
      expect(inboxIndexes.some(({ name }) => name === "idx_app_inbox_conversation_sequence")).toBe(true);
      expect(inboxIndexes.some(({ name }) => name === "idx_app_inbox_available")).toBe(true);
      expect(inboxIndexes.some(({ name }) => name === "idx_app_inbox_expired")).toBe(true);
      expect(inboxIndexes.some(({ name }) => name === "idx_app_inbox_task_wait_recovery")).toBe(true);
      expect(inboxIndexes.find(({ name }) => name === "idx_app_inbox_task_admission")).toMatchObject({ partial: 1 });
      const inboxSql = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'app_inbox_items'")
        .get() as { sql: string };
      expect(inboxSql.sql).toContain("'analysis'");
      expect(admissionPlanColumns.some(({ name }) => name === "registry_snapshot_id")).toBe(true);
      expect(admissionCommandColumns.some(({ name }) => name === "payload_version")).toBe(true);
      expect(conditionRouteIndexes.some(({ name }) => name === "idx_app_task_condition_routes_task")).toBe(true);
      expect(conditionIndexes.some(({ name }) => name === "idx_app_task_conditions_type_app")).toBe(true);
      expect(conditionIndexes.some(({ name }) => name === "idx_app_task_conditions_open_human_owner")).toBe(true);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'conversation_topics'").get()).not.toBeNull();
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'conversation_topic_tasks'").get()).not.toBeNull();
      expect(trigger.sql).toContain("OLD.session_id");
      expect(trigger.sql).toContain("i.origin_event_id = OLD.id");
      // References use indexed columns; only the matched receipt needs JSON inspection.
      expect(trigger.sql.match(/json_extract\([^,]+/g)).toEqual(["json_extract(i.handling", "json_extract(i.result"]);
      expect(trigger.sql).toContain("'$.result.review') IS NOT 'obsolete'");
      for (const name of ["idx_app_inbox_undelivered", "idx_app_inbox_undelivered_due"]) {
        expect(inboxIndexes.find(index => index.name === name)).toMatchObject({ partial: 1 });
      }
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'runtime_migrations'").get()).toBeNull();
      for (const domainTable of [
        "evaluations",
        "session_digests",
        "file_reads",
        "app_inbox_deliveries",
        "gym_runs",
        "gym_checks",
        "gym_prompts",
        "convention_checks",
        "convention_maturity",
        "knowledge_entries",
        "hypotheses",
        "experiments",
      ]) {
        expect(
          db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(domainTable),
        ).toBeNull();
      }
    } finally {
      db.close();
    }
  });

  it("installs and maintains the open-human Condition index on an existing populated database", () => {
    const db = openDatabase(":memory:");
    try {
      db.exec(`CREATE TABLE app_task_conditions (
        app_id TEXT NOT NULL, condition_id TEXT NOT NULL, state TEXT NOT NULL, condition_json TEXT NOT NULL,
        PRIMARY KEY(app_id, condition_id)
      )`);
      const insert = db.prepare("INSERT INTO app_task_conditions VALUES (?, ?, ?, ?)");
      insert.run("sample", "human", "unknown", JSON.stringify({ spec: { owner: "human:reviewer" } }));
      insert.run("sample", "app", "unknown", JSON.stringify({ spec: { owner: "app:may" } }));

      applyDbSchema(db);
      const indexedCount = () =>
        db
          .prepare(
            `SELECT COUNT(*) AS count
             FROM app_task_conditions INDEXED BY idx_app_task_conditions_open_human_owner
             WHERE state != 'true'
               AND (trim(json_extract(condition_json, '$.spec.owner')) = 'human'
                 OR trim(json_extract(condition_json, '$.spec.owner')) GLOB 'human:?*')`,
          )
          .get() as { count: number };
      expect(indexedCount()).toEqual({ count: 1 });
      db.prepare("UPDATE app_task_conditions SET state = 'true' WHERE condition_id = 'human'").run();
      expect(indexedCount()).toEqual({ count: 0 });
      db.prepare(
        "UPDATE app_task_conditions SET condition_json = json_set(condition_json, '$.spec.owner', 'human') WHERE condition_id = 'app'",
      ).run();
      expect(indexedCount()).toEqual({ count: 1 });
    } finally {
      db.close();
    }
  });

  it("upgrades an existing events table before creating dependent indexes", () => {
    const db = openDatabase(":memory:");
    try {
      db.exec(`
        CREATE TABLE events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_type TEXT NOT NULL,
          data TEXT,
          timestamp INTEGER NOT NULL
        );
        INSERT INTO events(event_type, data, timestamp) VALUES ('legacy.fact', '{"appId":"subject"}', 1);
      `);

      expect(() => applyDbSchema(db)).not.toThrow();
      expect(() => applyDbSchema(db)).not.toThrow();

      const columns = db.prepare("PRAGMA table_info(events)").all() as Array<{ name: string }>;
      const indexes = db.prepare("PRAGMA index_list(events)").all() as Array<{ name: string }>;

      expect(columns.some(({ name }) => name === "session_id")).toBe(true);
      expect(db.prepare("SELECT envelope_json, data FROM events WHERE id = 1").get()).toEqual({
        envelope_json: null,
        data: '{"appId":"subject"}',
      });
      expect(db.prepare("SELECT app_admission_attempts, app_admission_error FROM events WHERE id = 1").get()).toEqual({
        app_admission_attempts: 0,
        app_admission_error: null,
      });
      expect(columns.some(({ name }) => name === "workflow_run_id")).toBe(true);
      expect(columns.some(({ name }) => name === "delivery_status")).toBe(true);
      expect(columns.some(({ name }) => name === "idempotency_scope")).toBe(true);
      expect(indexes.some(({ name }) => name === "idx_events_session")).toBe(true);
      expect(indexes.some(({ name }) => name === "idx_events_idempotency")).toBe(true);
      expect(indexes.some(({ name }) => name === "idx_events_telegram_input")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("preserves only the retired direct-input recovery subset at marker cutover", () => {
    const db = openDatabase(":memory:");
    try {
      db.exec(`
        CREATE TABLE events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_type TEXT NOT NULL,
          data TEXT,
          body_ref TEXT,
          timestamp INTEGER NOT NULL,
          delivery_status TEXT DEFAULT 'pending'
        );
        INSERT INTO events(event_type, data, body_ref, timestamp, delivery_status) VALUES
          ('conversation.message.created', '{"approvalReply":{"hostApproval":{}}}', NULL, 1, 'pending'),
          ('conversation.message.created', '{}', 'event-bodies/large.json', 2, 'unhandled'),
          ('conversation.message.created', '{"approvalReply":{"hostApproval":{}}}', NULL, 3, 'accepted'),
          ('conversation.message.created', '{}', NULL, 4, 'pending'),
          ('unrelated.event', '{"approvalReply":{"hostApproval":{}}}', NULL, 5, 'pending');
      `);

      applyDbSchema(db);
      expect(db.prepare("SELECT id, app_admission_pending FROM events ORDER BY id").all()).toEqual([
        { id: 1, app_admission_pending: 1 },
        { id: 2, app_admission_pending: 1 },
        { id: 3, app_admission_pending: null },
        { id: 4, app_admission_pending: null },
        { id: 5, app_admission_pending: null },
      ]);
      applyDbSchema(db);
      expect(db.prepare("SELECT COUNT(*) AS count FROM events WHERE app_admission_pending = 1").get()).toEqual({ count: 2 });
    } finally {
      db.close();
    }
  });

  it("adds channel metadata to an existing App inbox table", () => {
    const db = openDatabase(":memory:");
    try {
      db.exec(`
        CREATE TABLE app_inbox_items (
          id TEXT PRIMARY KEY,
          app_id TEXT NOT NULL,
          parent_id TEXT,
          conversation_id TEXT,
          conversation_seq INTEGER,
          source_kind TEXT NOT NULL,
          source_id TEXT NOT NULL,
          input_kind TEXT NOT NULL,
          input_data TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          session_id TEXT,
          waiting_on_kind TEXT,
          waiting_on_id TEXT,
          result TEXT,
          available_at INTEGER,
          review_at INTEGER,
          lease_generation INTEGER NOT NULL DEFAULT 0,
          lease_owner TEXT,
          lease_expires_at INTEGER,
          idempotency_key TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          completed_at INTEGER
        );
        INSERT INTO app_inbox_items (
          id, app_id, source_kind, source_id, input_kind, input_data, status,
          available_at, created_at, updated_at
        ) VALUES ('legacy-pending', 'may', 'system', 'fixture', 'message', '{}', 'pending', 1, 1, 1);
      `);

      expect(() => applyDbSchema(db)).not.toThrow();
      expect(() => applyDbSchema(db)).not.toThrow();

      const columns = db.prepare("PRAGMA table_info(app_inbox_items)").all() as Array<{ name: string }>;
      expect(columns.map(({ name }) => name)).toEqual(
        expect.arrayContaining([
          "channel",
          "channel_target_id",
          "channel_thread_id",
          "channel_message_id",
          "reply_to_source_id",
          "origin_event_id",
          "recovery_json",
        ]),
      );
      expect(db.prepare("SELECT status, available_at, recovery_json FROM app_inbox_items WHERE id = ?").get("legacy-pending"))
        .toEqual({ status: "pending", available_at: 1, recovery_json: null });
      expect(() =>
        db.run(
          `INSERT INTO app_inbox_items (
             id, app_id, source_kind, source_id, input_kind, input_data, status,
             waiting_on_kind, waiting_on_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ["analysis-wait", "may", "human", "human:1", "message", "{}", "handling", "analysis", "a-1", 1, 1],
        ),
      ).not.toThrow();
    } finally {
      db.close();
    }
  });

  it("retires populated event_trace_links table and replaces retention trigger idempotently", () => {
    const db = openDatabase(":memory:");
    try {
      applyDbSchema(db);
      db.exec(`
        DROP TRIGGER IF EXISTS trg_events_referential_retention;
        CREATE TABLE event_trace_links (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          from_event_id INTEGER NOT NULL,
          to_event_id INTEGER NOT NULL,
          type TEXT NOT NULL DEFAULT 'reference',
          label TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          UNIQUE(from_event_id, to_event_id, type, label)
        );
        CREATE INDEX idx_event_trace_links_from ON event_trace_links(from_event_id, type);
        CREATE INDEX idx_event_trace_links_to ON event_trace_links(to_event_id, type);
        CREATE TRIGGER trg_events_referential_retention
        BEFORE DELETE ON events
        WHEN EXISTS (
          SELECT 1 FROM event_traces child WHERE child.parent_event_id = OLD.id
        ) OR EXISTS (
          SELECT 1 FROM event_trace_links l WHERE l.from_event_id = OLD.id OR l.to_event_id = OLD.id
        )
        BEGIN
          SELECT RAISE(ABORT, 'event row is still referenced by retained trace or open work');
        END;
        INSERT INTO events (id, event_type, timestamp) VALUES (1, 'fixture.root', 100), (2, 'fixture.child', 200), (3, 'fixture.leaf', 300);
        INSERT OR REPLACE INTO event_traces (event_id, trace_id, parent_event_id, visibility) VALUES
          (1, 'event:1', NULL, 'default'),
          (2, 'event:1', 1, 'detail'),
          (3, 'event:3', NULL, 'default');
        INSERT INTO event_trace_links (from_event_id, to_event_id, type, label, created_at) VALUES (3, 1, 'reference', 'legacy', 300);
      `);

      expect(() => applyDbSchema(db)).not.toThrow();
      expect(() => applyDbSchema(db)).not.toThrow();

      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%event_trace_links%'").all(),
      ).toEqual([]);
      expect(
        db.prepare("SELECT event_id, trace_id, parent_event_id, visibility FROM event_traces ORDER BY event_id").all(),
      ).toEqual([
        { event_id: 1, trace_id: "event:1", parent_event_id: null, visibility: "default" },
        { event_id: 2, trace_id: "event:1", parent_event_id: 1, visibility: "detail" },
        { event_id: 3, trace_id: "event:3", parent_event_id: null, visibility: "default" },
      ]);

      // Event 3 was only referenced by the retired event_trace_links row and can now be deleted;
      // Event 1 is still referenced by child trace row 2 and remains protected by the replacement trigger.
      expect(db.run("DELETE FROM events WHERE id = 3").changes).toBe(1);
      expect(db.run("DELETE FROM events WHERE id = 1").changes).toBe(0);
      db.run("INSERT INTO events (id, event_type, timestamp) VALUES (4, 'fixture.new', 400)");
      expect(db.prepare("SELECT id FROM events ORDER BY id").all()).toEqual([{ id: 1 }, { id: 2 }, { id: 4 }]);
    } finally {
      db.close();
    }
  });
});
