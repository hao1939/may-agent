import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDatabase } from "../../../lib/db.js";
import { HumanTaskService } from "../../human-task-service.js";
import { AppTaskResourceStore } from "./app-task-resource-store.js";
import { AppTaskRecoveryScheduler } from "../tasks/app-task-recovery.js";
import { admitConversationTaskInput } from "./conversation-task-turns.js";
import { admitTaskInput } from "./inbox.js";
import { trackAppTaskConditionEventForTasks } from "../tasks/app-task-condition-tracker.js";
import { listRuntimeTaskViews, readRuntimeTaskView } from "../reads/app-read.js";
import type { AppTaskResource } from "../tasks/app-task-state.js";
import {
  readTaskSnapshot,
  commitTaskMutation,
  ResourceTaskMutationStaleError,
  type AppTaskContext,
  type TaskTree,
} from "../tasks/app-task-store.js";
import {
  claimObservedAppTask,
  cancelAppTask,
  appTaskContext,
  completeAppTask,
  deferAppTask,
  observeAppTaskIntent,
  recordAppTaskTrigger,
  recordAppTaskAttemptWorkspace,
  reportAppTaskFailure,
  readAppTaskAdmissionOutcome,
  readAppTaskChildContext,
} from "../tasks/app-task-reconciler.js";

const roots: string[] = [];

afterEach(() => {
  setSystemTime();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function resource(id: string, phase: AppTaskResource["status"]["phase"] = "pending"): AppTaskResource {
  return {
    metadata: { id, generation: 1, resourceVersion: 1 },
    spec: {
      outcome: `finish ${id}`,
      acceptance: ["done"],
      parentId: "project",
      priority: "P2",
    },
    status: {
      observedGeneration: 0,
      phase,
      lane: id === "human" ? "human" : "normal",
      updatedAt: "2026-08-21T00:00:00.000Z",
    },
  };
}

function fixture(): TaskTree {
  const active = resource("active", "running");
  active.status.currentAttemptId = "attempt-1";
  return {
    version: 1,
    project: "example",
    project_lifecycle: "active",
    root_task_id: "project",
    groups: { project: { id: "project", parent_id: null } },
    resources: { human: resource("human"), normal: resource("normal", "waiting"), active },
    attempts: {
      "attempt-1": {
        metadata: { id: "attempt-1", resourceVersion: 1 },
        taskId: "active",
        taskGeneration: 1,
        specHash: "hash",
        owner: "may",
        handler: "agent",
        runtimeId: "old-runtime",
        state: "running",
        reason: "test",
        startedAt: "2026-08-21T00:00:00.000Z",
        lease: {
          id: "lease-1",
          version: 1,
          lastActivityAt: "2026-08-21T00:00:00.000Z",
          expiresAt: "2026-08-21T00:00:01.000Z",
          runtimeId: "old-runtime",
          sessionId: "session-1",
        },
        sessionId: "session-1",
      },
    },
    taskTriggers: {
      human: {
        taskId: "human",
        taskGeneration: 1,
        resourceVersion: 1,
        event: { type: "message.created", eventId: 7 },
        observedAt: "2026-08-21T00:00:00.000Z",
      },
    },
    tasks: {},
  };
}

function open() {
  const root = mkdtempSync(join(tmpdir(), "may-task-resources-"));
  roots.push(root);
  return AppTaskResourceStore.openStandalone(join(root, "host.sqlite"), "example");
}

describe("AppTaskResourceStore", () => {
  it("normalizes retained snapshot imports after the database upgrade without changing evidence", () => {
    const store = open();
    const snapshot = fixture();
    snapshot.attempts!["attempt-1"]!.handler = "owner:may";
    Object.assign(snapshot.resources!.active!.spec, { mode: "maintain" });
    snapshot.conditions = { approval: {
      metadata: { id: "approval", generation: 1, resourceVersion: 1 },
      spec: { type: "project.approval.submitted", subject: "change:1", expected: true, owner: "Hao" },
      status: { state: "unknown", observedGeneration: 0, updatedAt: "2026-08-21T00:00:00.000Z" },
    } };
    const original = structuredClone(snapshot);
    try {
      store.bootstrapSnapshot(snapshot, "retained");
      expect(store.readAttempt("attempt-1")).toEqual({ ...original.attempts!["attempt-1"], handler: "agent:may" });
      expect(store.readTask("active")!.metadata).toEqual(original.resources!.active!.metadata);
      expect(store.readTask("active")!.spec).not.toHaveProperty("mode");
      expect(store.readTaskContext({ taskIds: [], conditionIds: ["approval"] }).conditions!.approval!.spec.owner).toBe("human:Hao");
      expect(snapshot).toEqual(original);
    } finally { store.close(); }
  });
  it.each([false, true])("recovers exact workspace beyond recent execution history and restart (legacy=%s)", (legacy) => {
    const root = mkdtempSync(join(tmpdir(), "may-workspace-reference-"));
    roots.push(root);
    const path = join(root, "host.sqlite");
    let store = AppTaskResourceStore.openStandalone(path, "example");
    const config = appTaskContext({ appDir: root, projectDir: root, agent: "may", maxConcurrent: 2, resourceStore: store });
    try {
      store.bootstrapSnapshot(fixture(), "fixture");
      const claim = claimObservedAppTask(config, { taskId: "normal", appAgent: "may", handler: "agent" });
      if (claim.kind !== "claimed") throw new Error("expected claim");
      const workspace = {
        kind: "task-worktree" as const, path: join(root, "retained"), branch: "task/retained",
        baseRef: "main", baseCommit: "base", headCommit: "head", disposition: "active" as const,
      };
      expect(recordAppTaskAttemptWorkspace(config, claim, workspace)).toBe(true);
      completeAppTask(config, claim, { summary: "Contribution accepted; branch retained" });
      const nativeStartTime = Date.now() + 1;
      for (let index = 0; index < 20; index++) {
        // This fixture requires later attempts outside the original history,
        // independently of wall-clock granularity and random identity order.
        setSystemTime(nativeStartTime + index);
        recordAppTaskTrigger(config, "normal", { type: "native.check", eventId: 100 + index });
        const native = claimObservedAppTask(config, { taskId: "normal", appAgent: "may", handler: "native" });
        if (native.kind !== "claimed") throw new Error("expected native claim");
        completeAppTask(config, native, { summary: "Native check complete" });
      }
      expect(store.readTaskContext({ taskIds: ["normal"] }).attempts?.[claim.attemptId]).toBeUndefined();
      expect(recordAppTaskAttemptWorkspace(config, claim, { ...workspace, path: "stale" })).toBe(false);
      if (legacy) {
        const task = store.readTask("normal")!;
        delete task.status.workspaceAttemptId;
        expect(store.replaceTask({ expectedResourceVersion: task.metadata.resourceVersion, resource: task, ready: false })).toBe(true);
      }
      store.close();
      store = AppTaskResourceStore.openStandalone(path, "example");
      expect(store.readTaskWorkspace("normal", 1)).toEqual(workspace);
      expect(store.readTaskWorkspace("normal", 2)).toBeUndefined();
      expect(store.readTaskWorkspace("human", 1)).toBeUndefined();
      const task = store.readTask("normal")!;
      task.status.workspaceAttemptId = "missing";
      expect(store.replaceTask({ expectedResourceVersion: task.metadata.resourceVersion, resource: task, ready: false })).toBe(true);
      expect(() => store.readTaskWorkspace("normal", 1)).toThrow("invalid workspace attempt reference");
    } finally {
      store.close();
    }
  });

  it("backfills retained input identities during bootstrap without retaining duplicate event bodies", () => {
    const store = open();
    try {
      const tree = fixture();
      const attempt = tree.attempts!["attempt-1"]!;
      attempt.events = [{ event: { type: "sample.fact", eventId: 11 }, observedAt: attempt.startedAt }];
      attempt.acceptedResult = { state: "converged", summary: "Accepted", facts: [], acceptedLiveEventIds: [13] };
      tree.attempts!["legacy"] = {
        ...attempt,
        metadata: { id: "legacy", resourceVersion: 1 },
        state: "completed",
        events: undefined,
        acceptedResult: undefined,
        trigger: { type: "sample.fact", eventId: 12 },
      };
      store.bootstrapSnapshot(tree, "fixture");
      const pending = store.readTrigger("human");
      for (const eventId of [11, 12, 13]) expect(store.hasTaskEvent("active", { eventId })).toBeTrue();
      expect(store.hasTaskEvent("human", { eventId: 11 })).toBeFalse();
      expect(store.readTrigger("human")).toEqual(pending);
      expect(store.readTrigger("active")).toBeNull();
      expect(store.db.prepare("SELECT DISTINCT event_json FROM app_task_events").all()).toEqual([{ event_json: "{}" }]);
      // Identities outlive later attempt-history pruning; reopen does not need
      // that history again and does not change Task state.
      expect(
        store.commit({
          fences: [{ taskId: "active", resourceVersion: store.readTask("active")!.metadata.resourceVersion }],
          deleteAttemptIds: ["legacy"],
        }),
      ).toBeTrue();
      expect(AppTaskResourceStore.fromDb(store.db, "example").hasTaskEvent("active", { eventId: 12 })).toBeTrue();
    } finally {
      store.close();
    }
  });

  it("fences a background claim against another writer's pause while permitting admitted human Conversation input", () => {
    const root = mkdtempSync(join(tmpdir(), "may-task-pause-fence-"));
    roots.push(root);
    const path = join(root, "host.sqlite");
    const store = AppTaskResourceStore.openStandalone(path, "example");
    const peer = AppTaskResourceStore.openStandalone(path, "example");
    const config = appTaskContext({
      appDir: root,
      projectDir: root,
      agent: "example",
      maxConcurrent: 1,
      resourceStore: store,
    });
    try {
      store.bootstrapSnapshot(
        {
          project: "example",
          project_lifecycle: "active",
          root_task_id: "root",
          groups: { root: { id: "root", parent_id: null } },
        },
        "fixture",
      );
      observeAppTaskIntent(config, {
        appAgent: "example",
        intent: { id: "work", parentId: "root", outcome: "Background work", acceptance: ["Handled"] },
      });
      const commit = store.commit.bind(store);
      let raced = false;
      store.commit = (mutation) => {
        if (!raced && mutation.attempts?.some((attempt) => attempt.state === "running")) {
          raced = true;
          peer.setProjectLifecycle("paused");
        }
        return commit(mutation);
      };
      expect(claimObservedAppTask(config, { taskId: "work", appAgent: "example", handler: "agent" }).kind).toBe(
        "waiting",
      );
      expect(raced).toBe(true);
      expect(store.readTask("work")?.status.currentAttemptId).toBeUndefined();
      expect(store.readTaskContext({ taskIds: ["work"] }).attempts).toEqual({});
      const human = admitConversationTaskInput(config, {
        appId: "example",
        conversationId: "chat",
        source: { kind: "human", id: "ask" },
        input: { kind: "message", data: { text: "Discuss the paused work" } },
        intent: {
          parentId: "root",
          executor: "agent",
          outcome: "Discuss",
          acceptance: ["Reply"],
        },
      });
      const claimed = claimObservedAppTask(config, {
        taskId: human.taskId,
        appAgent: "example",
        handler: "executor:agent",
      });
      expect(claimed.kind).toBe("claimed");
      expect(peer.projectLifecycle()).toBe("paused");
      expect(peer.readTask(human.taskId)?.status.currentAttemptId).toBeDefined();
      expect(peer.readTask("work")?.status.currentAttemptId).toBeUndefined();
    } finally {
      peer.close();
      store.close();
    }
  });
  it("refuses to silently promote or activate an unsupported schema_version on open or discovery", () => {
    const store = open();
    try {
      store.bootstrapSnapshot(fixture(), "fixture");
      store.db
        .prepare("UPDATE app_task_store_meta SET value = '2' WHERE app_id = ? AND key = 'schema_version'")
        .run("example");
      expect(() => AppTaskResourceStore.fromDb(store.db, "example")).toThrow(
        "Task resource store for example has unsupported schema_version 2 (expected 4)",
      );
      expect(() => AppTaskResourceStore.activeFromDb(store.db, "example")).toThrow(
        "Task resource store for example has unsupported schema_version 2 (expected 4)",
      );
      expect(() => AppTaskResourceStore.inspectFromDb(store.db, "example")).toThrow(
        "Task resource store for example has unsupported schema_version 2 (expected 4)",
      );
      expect(
        store.db
          .prepare("SELECT value FROM app_task_store_meta WHERE app_id = ? AND key = 'schema_version'")
          .get("example"),
      ).toEqual({ value: "2" });
    } finally {
      store.close();
    }
  });
  it("normalizes legacy Condition evidence into facts when reading stored Conditions", () => {
    const root = mkdtempSync(join(tmpdir(), "may-task-resource-legacy-"));
    roots.push(root);
    const store = AppTaskResourceStore.openStandalone(join(root, "host.sqlite"), "example");
    const legacy = resource("legacy");
    legacy.status.conditionIds = ["legacy-condition"];
    store.bootstrapSnapshot(
      {
        project: "example",
        root_task_id: "project",
        resources: { legacy },
        conditions: {
          "legacy-condition": {
            metadata: { id: "legacy-condition", generation: 1, resourceVersion: 1 },
            spec: { type: "legacy.completed", subject: "legacy", expected: "done", owner: "app:example" },
            status: {
              state: "unknown",
              observedGeneration: 0,
              updatedAt: "2026-08-21T00:00:00.000Z",
              observed: { evidence: "App-owned data" },
            },
          },
        },
      },
      "legacy",
    );
    store.db
      .prepare("UPDATE app_task_conditions SET condition_json = ? WHERE app_id = ? AND condition_id = ?")
      .run(
        JSON.stringify({
          metadata: { id: "legacy-condition", generation: 1, resourceVersion: 1 },
          spec: { type: "legacy.completed", subject: "legacy", expected: "done" },
          status: {
            state: "unknown",
            observedGeneration: 0,
            updatedAt: "2026-08-21T00:00:00.000Z",
            evidence: ["Saved Condition observation"],
            observed: { evidence: "App-owned data" },
          },
        }),
        "example",
        "legacy-condition",
      );
    const saved = store.db.prepare("SELECT condition_json FROM app_task_conditions").get();
    store.close();
    const reopened = AppTaskResourceStore.openStandalone(join(root, "host.sqlite"), "example");
    try {
      const conditions = [
        reopened.readTaskConditions("legacy")[0],
        reopened.readConditionRoutes("legacy.completed")[0]?.condition,
        reopened.readConditionRoutesForAllApps("legacy.completed")[0]?.condition,
        reopened.readSnapshot().conditions?.["legacy-condition"],
        reopened.readTaskContext({ taskIds: ["legacy"] }).conditions?.["legacy-condition"],
      ];
      for (const condition of conditions) {
        expect(condition?.status.facts).toEqual(["Saved Condition observation"]);
        expect(condition?.status).not.toHaveProperty("evidence");
        expect(condition?.status.observed).toEqual({ evidence: "App-owned data" });
      }
      expect(reopened.db.prepare("SELECT condition_json FROM app_task_conditions").get()).toEqual(saved);
    } finally {
      reopened.close();
    }
  });

  it("reads direct children and dependents through exact relationship indexes", () => {
    const root = mkdtempSync(join(tmpdir(), "may-task-resource-relations-"));
    roots.push(root);
    const db = openDatabase(join(root, "host.sqlite"));
    const store = AppTaskResourceStore.fromDb(db, "example");
    const tree = fixture();
    const child = resource("child");
    child.spec.parentId = "normal";
    const dependent = resource("dependent");
    dependent.spec.dependsOn = ["normal"];
    const unrelated = resource("unrelated");
    tree.resources = { normal: tree.resources!.normal!, child, dependent, unrelated };
    tree.attempts = {};
    tree.taskTriggers = {};
    store.bootstrapSnapshot(tree, "revision-1");

    const context = store.readTaskContext({ taskIds: ["normal"] });
    expect(Object.keys(context.resources ?? {}).sort()).toEqual(["child", "dependent", "normal"]);
    expect(context.resources?.unrelated).toBeUndefined();
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT task.task_id
         FROM app_task_relations relation
         JOIN app_tasks task
           ON task.app_id = relation.app_id AND task.task_id = relation.source_task_id
         WHERE relation.app_id = ? AND relation.target_task_id IN (?)`,
      )
      .all("example", "normal") as Array<{ detail?: string }>;
    expect(plan.some(({ detail }) => detail?.includes("idx_app_task_relations_target"))).toBeTrue();
    expect(plan.some(({ detail }) => detail?.includes("sqlite_autoindex_app_tasks_1"))).toBeTrue();
    db.close();
  });

  it("bounds direct children for read-only context without loading dependents", () => {
    const store = open();
    const tree = fixture();
    tree.resources = { normal: tree.resources!.normal! };
    tree.attempts = {};
    tree.taskTriggers = {};
    for (let index = 0; index < 20; index += 1) {
      const suffix = String(index).padStart(2, "0");
      const child = resource(`child-${suffix}`);
      child.spec.parentId = "normal";
      tree.resources[child.metadata.id] = child;
      const dependent = resource(`dependent-${suffix}`);
      dependent.spec.dependsOn = ["normal"];
      tree.resources[dependent.metadata.id] = dependent;
    }
    store.bootstrapSnapshot(tree, "revision-1");

    const context = store.readTaskContext({ taskIds: ["normal"] }, { includeHistory: false, childLimit: 2 });

    expect(Object.keys(context.resources ?? {}).sort()).toEqual(["child-00", "child-01", "normal"]);
    expect(Object.keys(context.attempts ?? {})).toEqual([]);
    store.close();
  });

  it("loads selected children's dependency evidence without expanding the child frontier", () => {
    const store = open();
    try {
      const tree = fixture();
      const selected = resource("child-00");
      selected.spec.parentId = "normal";
      selected.spec.dependsOn = ["dependency"];
      const dependency = resource("dependency", "converged");
      dependency.spec.parentId = "other-parent";
      dependency.status.observedGeneration = dependency.metadata.generation;
      const dependent = resource("unrelated-dependent");
      dependent.spec.dependsOn = ["dependency"];
      const grandchild = resource("grandchild");
      grandchild.spec.parentId = selected.metadata.id;
      const dependencyChild = resource("dependency-child");
      dependencyChild.spec.parentId = dependency.metadata.id;
      tree.resources = { normal: tree.resources!.normal!, "child-00": selected, dependency,
        "unrelated-dependent": dependent, grandchild, "dependency-child": dependencyChild,
        "other-parent": resource("other-parent") };
      for (let index = 1; index < 20; index += 1) {
        const child = resource(`child-${String(index).padStart(2, "0")}`);
        child.spec.parentId = "normal";
        tree.resources[child.metadata.id] = child;
      }
      tree.attempts = {};
      tree.taskTriggers = {};
      store.bootstrapSnapshot(tree, "dependency-context");

      const context = store.readTaskContext({ taskIds: ["normal"] }, { includeHistory: false, childLimit: 1 });
      expect(Object.keys(context.resources ?? {}).sort()).toEqual(["child-00", "dependency", "normal", "other-parent"]);
      expect(context.resources?.dependency?.status).toMatchObject({ phase: "converged", observedGeneration: 1 });
      expect(context.attempts).toEqual({});
    } finally {
      store.close();
    }
  });

  it.each([false, true])("bounds selected-child dependency reads independently of chain depth (history=%s)", (includeHistory) => {
    const readCounts: number[] = [];
    for (const depth of [1, 256]) {
      const store = open();
      try {
        const tree = fixture();
        const child = resource("child");
        child.spec.parentId = "normal";
        child.spec.dependsOn = ["dependency-0"];
        const dependencyParent = resource("dependency-parent");
        tree.resources = { normal: resource("normal"), child, "dependency-parent": dependencyParent };
        tree.attempts = {};
        tree.taskTriggers = {};
        for (let index = 0; index < depth; index += 1) {
          const dependency = resource(`dependency-${index}`, "converged");
          dependency.spec.parentId = dependencyParent.metadata.id;
          dependency.status.observedGeneration = dependency.metadata.generation;
          if (index + 1 < depth) dependency.spec.dependsOn = [`dependency-${index + 1}`];
          tree.resources[dependency.metadata.id] = dependency;
        }
        store.bootstrapSnapshot(tree, `chain-${depth}`);

        const prepare = spyOn(store.db, "prepare");
        let context: TaskTree;
        try {
          context = store.readTaskContext({ taskIds: ["normal"] }, { includeHistory, childLimit: 1 });
          readCounts.push(prepare.mock.calls.length);
        } finally {
          prepare.mockRestore();
        }
        // Adding 255 upstream dependencies must not add queries or resources.
        expect(readCounts.at(-1)!).toBeLessThanOrEqual(readCounts[0]!);
        expect(Object.keys(context.resources ?? {}).sort()).toEqual(["child", "dependency-0", "dependency-parent", "normal"]);
        expect(context.resources?.["dependency-0"]?.status).toMatchObject({ phase: "converged", observedGeneration: 1 });
        const config = appTaskContext({ appDir: roots.at(-1)!, agent: "owner", maxConcurrent: 1, resourceStore: store });
        expect(readAppTaskChildContext(config, "normal").live).toEqual([
          expect.objectContaining({ taskId: "child", readiness: expect.objectContaining({ state: "ready" }) }),
        ]);
      } finally {
        store.close();
      }
    }
  });

  it("keeps cancelled children out of the live context limit and reads their terminal facts separately", () => {
    const store = open();
    try {
      const tree = fixture();
      tree.resources = { normal: tree.resources!.normal! };
      tree.attempts = {};
      tree.taskTriggers = {};
      for (let index = 0; index < 20; index += 1) {
        const child = resource(`child-${String(index).padStart(2, "0")}`);
        child.spec.parentId = "normal";
        tree.resources[child.metadata.id] = child;
      }
      store.bootstrapSnapshot(tree, "revision-1");
      const config = appTaskContext({
        appDir: roots.at(-1)!,
        agent: "owner",
        maxConcurrent: 1,
        resourceStore: store,
      });
      for (let index = 0; index < 18; index += 1) {
        const child = store.readTask(`child-${String(index).padStart(2, "0")}`)!;
        cancelAppTask(config, {
          appId: "example",
          taskId: child.metadata.id,
          expectedGeneration: child.metadata.generation,
          expectedResourceVersion: child.metadata.resourceVersion,
          reason: "Optional work no longer needed",
        });
      }

      const bounded = store.readTaskContext({ taskIds: ["normal"] }, { includeHistory: false, childLimit: 2 });
      expect(Object.keys(bounded.resources ?? {}).sort()).toEqual(["child-18", "child-19", "normal"]);
      const terminal = store.readCancelledChildren("normal", 2);
      expect(terminal).toHaveLength(2);
      expect(terminal.every((child) => child.summary.includes("Cancelled by human"))).toBe(true);
      expect(store.readCancelledChildren("unrelated", 2)).toEqual([]);
      const full = store.readTaskContext({ taskIds: ["normal"] });
      expect(Object.keys(full.cancellations ?? {})).toHaveLength(18);
      expect(full.cancellations).toEqual(store.readSnapshot().cancellations);
    } finally {
      store.close();
    }
  });

  it("can read one exact Task without loading its children or attempt history", () => {
    const store = open();
    const tree = fixture();
    tree.resources = { normal: tree.resources!.normal! };
    tree.attempts = {};
    tree.taskTriggers = {};
    for (let index = 0; index < 20; index += 1) {
      const child = resource(`child-${index}`);
      child.spec.parentId = "normal";
      tree.resources[child.metadata.id] = child;
    }
    store.bootstrapSnapshot(tree, "revision-1");

    const context = store.readTaskContext({ taskIds: ["normal"] }, { includeHistory: false, childLimit: 0 });

    expect(Object.keys(context.resources ?? {})).toEqual(["normal"]);
    expect(Object.keys(context.attempts ?? {})).toEqual([]);
    store.close();
  });

  it("rejects sharing a Condition across Tasks and prunes a detached Task-owned Condition", () => {
    const store = open();
    const sharedTree = fixture();
    const shared = resource("shared", "waiting");
    sharedTree.resources!.normal!.status.conditionIds = ["shared-condition"];
    shared.status.conditionIds = ["shared-condition"];
    sharedTree.resources!.shared = shared;
    sharedTree.conditions = {
      "shared-condition": {
        metadata: { id: "shared-condition", generation: 1, resourceVersion: 1 },
        spec: { type: "review.completed", subject: "shared", expected: "done" },
        status: {
          observedGeneration: 0,
          state: "unknown",
          createdAt: "2026-08-21T00:00:00.000Z",
          observedAt: "2026-08-21T00:00:00.000Z",
        },
      },
    };
    expect(() => store.bootstrapSnapshot(sharedTree, "revision-shared")).toThrow(
      "Condition shared-condition is already linked to another task",
    );

    const tree = fixture();
    tree.resources!.normal!.status.conditionIds = ["owned-condition"];
    tree.conditions = {
      "owned-condition": {
        metadata: { id: "owned-condition", generation: 1, resourceVersion: 1 },
        spec: { type: "review.completed", subject: "owned", expected: "done" },
        status: {
          observedGeneration: 0,
          state: "unknown",
          createdAt: "2026-08-21T00:00:00.000Z",
          observedAt: "2026-08-21T00:00:00.000Z",
        },
      },
    };
    store.bootstrapSnapshot(tree, "revision-1");

    const current = store.readTask("normal")!;
    const next = structuredClone(current);
    next.metadata.resourceVersion += 1;
    next.status.conditionIds = [];
    expect(
      store.commit({
        fences: [{ taskId: "normal", resourceVersion: current.metadata.resourceVersion }],
        tasks: [{ resource: next, ready: false }],
        pruneConditionIds: ["owned-condition"],
      }),
    ).toBeTrue();
    expect(store.readSnapshot().conditions?.["owned-condition"]).toBeUndefined();
    store.close();
  });

  it("bootstraps a normalized resource snapshot", () => {
    const store = open();
    const tree = fixture() as TaskTree & { satisfied_dependency_ids?: string[] };
    const legacyGroup = tree.groups!.project as TaskTree["groups"][string] & {
      children?: string[];
      goal?: string;
      state?: string;
    };
    legacyGroup.children = ["human", "normal", "active"];
    legacyGroup.goal = "legacy group task";
    legacyGroup.state = "backlog";
    tree.satisfied_dependency_ids = ["legacy-derived-copy"];
    store.bootstrapSnapshot(tree, "revision-1", ["human"]);

    expect(store.sourceRevision()).toBe("revision-1");
    expect(store.isActive()).toBeTrue();
    expect(store.readTask("human")).toEqual(tree.resources?.human);
    expect(store.listRecoveryCandidates().items).toEqual([
      expect.objectContaining({ taskId: "human", lane: "human", ready: true, changed: true }),
      expect.objectContaining({ taskId: "active", lane: "normal", leaseUntil: 1_787_270_401_000 }),
      expect.objectContaining({ taskId: "normal", lane: "normal", ready: false, changed: true }),
    ]);
    expect(store.isActive()).toBeTrue();
    const snapshot = store.readSnapshot();
    expect(snapshot.resources).toEqual(tree.resources);
    expect(snapshot.groups?.project).not.toHaveProperty("state");
    expect(snapshot.groups?.project).not.toHaveProperty("children");
    expect(snapshot.groups?.project).not.toHaveProperty("goal");
    expect(snapshot).not.toHaveProperty("satisfied_dependency_ids");
    store.close();
  });

  it("round-trips human and explicit App cancellation through snapshot bootstrap and reopen", () => {
    const source = open();
    const target = open();
    const path = join(roots.at(-1)!, "host.sqlite");
    try {
      const tree = fixture();
      tree.project_lifecycle = "active";
      tree.resources = { human: resource("human") };
      tree.attempts = {};
      tree.taskTriggers = {};
      source.bootstrapSnapshot(tree, "source");
      const config = appTaskContext({
        appDir: roots.at(-2)!,
        projectDir: roots.at(-2)!,
        agent: "owner",
        maxConcurrent: 1,
        resourceStore: source,
      });
      cancelAppTask(config, {
        appId: "example",
        taskId: "human",
        expectedGeneration: 1,
        expectedResourceVersion: 1,
        reason: "Human stopped the work",
      });
      observeAppTaskIntent(config, {
        appAgent: "owner",
        intent: { id: "optional", ...resource("optional").spec },
      });
      const claim = claimObservedAppTask(config, { taskId: "optional", appAgent: "owner", handler: "agent" });
      if (claim.kind !== "claimed") throw new Error(`expected optional Task claim, got ${JSON.stringify(claim)}`);
      reportAppTaskFailure(config, claim, {
        summary: "Optional work is not feasible",
        facts: ["analysis:feasibility"],
        result: { partial: "Findings" },
      });
      expect(source.readCancellation("optional")).toBeNull();
      const optional = source.readTask("optional")!;
      cancelAppTask(config, { appId: "example", taskId: "optional", decision: "app-policy", reason: "Owner withdrew optional work",
        expectedGeneration: optional.metadata.generation, expectedResourceVersion: optional.metadata.resourceVersion });
      const snapshot = source.readSnapshot();
      target.bootstrapSnapshot(snapshot, "copied", ["human", "optional"]);
      expect(target.readSnapshot()).toEqual(snapshot);
      expect(target.readCancellation("optional")?.kind).toBe("cancelled");
      expect(target.readAttempt(claim.attemptId)?.acceptedResult?.result).toEqual({ partial: "Findings" });
    } finally {
      source.close();
      target.close();
    }
    const reopened = AppTaskResourceStore.openStandalone(path, "example");
    try {
      const config = appTaskContext({
        appDir: roots.at(-1)!,
        projectDir: roots.at(-1)!,
        agent: "owner",
        maxConcurrent: 1,
        resourceStore: reopened,
      });
      for (const taskId of ["human", "optional"]) {
        expect(reopened.isCancelled(taskId)).toBe(true);
        expect(claimObservedAppTask(config, { taskId, appAgent: "owner", handler: "agent" }).kind).toBe("completed");
      }
      expect(reopened.listRecoveryCandidates().items).toEqual([]);
      expect(reopened.readCancelledChildren("project", 8)).toHaveLength(2);
    } finally {
      reopened.close();
    }
  });

  it("atomically bootstraps a new active resource authority", () => {
    const store = open();
    const tree = fixture();
    tree.project_lifecycle = "active";

    store.bootstrapSnapshot(tree, "seed:revision-1");

    expect(store.isActive()).toBeTrue();
    expect(store.projectLifecycle()).toBe("active");
    expect(store.sourceRevision()).toBe("seed:revision-1");
    expect(store.readTask("human")).toEqual(tree.resources?.human);
    store.close();
  });

  it("prunes already-converted app_task_receipts rows on upgrade while rejecting unconverted receipts", () => {
    const root = mkdtempSync(join(tmpdir(), "app-task-legacy-receipts-"));
    roots.push(root);
    const path = join(root, "tasks.sqlite");
    const store = AppTaskResourceStore.openStandalone(path, "example");
    store.bootstrapSnapshot(fixture(), "seed:v4-with-receipts");
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS app_task_receipts (
        app_id TEXT NOT NULL, receipt_id TEXT NOT NULL, parent_id TEXT NOT NULL,
        completed_at INTEGER NOT NULL, receipt_json TEXT NOT NULL,
        PRIMARY KEY(app_id, receipt_id)
      );
    `);
    // Converted receipt: has a matching retired:task-receipt attempt and closed Task.
    store.db
      .prepare(
        `INSERT INTO app_task_attempts(
           app_id, attempt_id, task_id, task_generation, state, started_at, attempt_json
         ) VALUES ('example', 'receipt:converted-1', 'converted-task', 1, 'completed', 10, ?)`,
      )
      .run(
        JSON.stringify({
          metadata: { id: "receipt:converted-1", resourceVersion: 1 },
          taskId: "converted-task",
          taskGeneration: 1,
          specHash: "hash-converted",
          owner: "owner",
          handler: "agent:owner",
          runtimeId: "retired:task-receipt",
          state: "completed",
          summary: "Converted outcome",
          startedAt: new Date(10).toISOString(),
          finishedAt: new Date(10).toISOString(),
          acceptedResult: {
            state: "converged",
            summary: "Converted outcome",
            response: "Converted response",
            facts: ["converted:proof"],
          },
        }),
      );
    store.db
      .prepare(
        `INSERT INTO app_task_cancellations(app_id, task_id, requested_at, reason, cancellation_json)
         VALUES ('example', 'converted-task', 10, 'Already completed', ?)`,
      )
      .run(
        JSON.stringify({
          kind: "closed",
          appId: "example",
          taskId: "converted-task",
          generation: 1,
          resourceVersion: 2,
          acceptedResultAttemptId: "receipt:converted-1",
          outcome: "Finish converted-task",
          reason: "Already completed",
          summary: "Converted outcome",
          response: "Converted response",
          facts: ["converted:proof"],
          cancelledAt: new Date(10).toISOString(),
        }),
      );
    store.db
      .prepare(
        `INSERT INTO app_task_receipts(app_id, receipt_id, parent_id, completed_at, receipt_json)
         VALUES ('example', 'converted-task', 'project', 10, ?)`,
      )
      .run(JSON.stringify({ metadata: { id: "converted-task", generation: 1, resourceVersion: 1 }, specHash: "hash-converted" }));
    store.db.exec("DELETE FROM host_schema_migrations");
    store.close();

    // Reopening a database whose receipts were all converted prunes the legacy table and preserves results.
    const upgraded = AppTaskResourceStore.openStandalone(path, "example");
    try {
      expect(
        upgraded.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_task_receipts'").get(),
      ).toBeNull();
      expect(upgraded.readCancellation("converted-task")).toMatchObject({
        kind: "closed",
        summary: "Converted outcome",
        response: "Converted response",
      });
      const service = new HumanTaskService(upgraded.db, {
        snapshot: () => ({ id: "v4", generation: 1, entries: [] }),
      });
      const listed = service.listTasks({ includeDone: true }).items.find((item) => item.taskId === "converted-task");
      expect(listed).toMatchObject({
        appId: "example",
        taskId: "converted-task",
        status: "closed",
        summary: "Converted outcome",
      });
      expect(service.getTask({ ref: listed!.ref })).toMatchObject({
        appId: "example",
        taskId: "converted-task",
        status: "closed",
        summary: "Converted outcome",
        response: "Converted response",
      });
      expect(service.getTask({ appId: "example", taskId: "converted-task" })).toMatchObject({
        status: "closed",
        summary: "Converted outcome",
        response: "Converted response",
      });
      const insertRetiredAttempt = (appId: string, attemptId: string, taskId: string, generation: number, specHash: string) =>
        upgraded.db
          .prepare(
            `INSERT INTO app_task_attempts(
               app_id, attempt_id, task_id, task_generation, state, started_at, attempt_json
             ) VALUES (?, ?, ?, ?, 'completed', 10, ?)`,
          )
          .run(
            appId,
            attemptId,
            taskId,
            generation,
            JSON.stringify({
              metadata: { id: attemptId, resourceVersion: 1 },
              taskId,
              taskGeneration: generation,
              specHash,
              owner: "owner",
              handler: "agent:owner",
              runtimeId: "retired:task-receipt",
              state: "completed",
              summary: "Converted outcome",
              startedAt: new Date(10).toISOString(),
              finishedAt: new Date(10).toISOString(),
            }),
          );
      insertRetiredAttempt("example", "receipt:gen-mismatch", "gen-mismatch", 1, "hash-match");
      insertRetiredAttempt("example", "receipt:hash-mismatch", "hash-mismatch", 1, "hash-one");
      insertRetiredAttempt("other-app", "receipt:app-mismatch", "app-mismatch", 1, "hash-match");

      // Reconstruct the legacy table to verify that generation, specHash, and appId mismatches
      // are NOT deleted by ensureTaskResourceSchema() and fail closed on open:
      upgraded.db.exec(`
        CREATE TABLE IF NOT EXISTS app_task_receipts (
          app_id TEXT NOT NULL, receipt_id TEXT NOT NULL, parent_id TEXT NOT NULL,
          completed_at INTEGER NOT NULL, receipt_json TEXT NOT NULL,
          PRIMARY KEY(app_id, receipt_id)
        );
      `);
    } finally {
      upgraded.close();
    }

    for (const [expectedId, generation, specHash] of [
      ["gen-mismatch", 2, "hash-match"],
      ["hash-mismatch", 1, "hash-two"],
      ["app-mismatch", 1, "hash-match"],
      ["receipt-only", 1, "missing"],
      ["normal", 1, "missing"],
    ] as const) {
      const seedDb = openDatabase(path);
      try {
        seedDb
          .prepare(
            `INSERT INTO app_task_receipts(app_id, receipt_id, parent_id, completed_at, receipt_json)
             VALUES ('example', ?, 'project', 10, ?)`,
          )
          .run(expectedId, JSON.stringify({ metadata: { id: expectedId, generation, resourceVersion: 1 }, specHash }));
      } finally {
        seedDb.close();
      }
      expect(() => AppTaskResourceStore.openStandalone(path, "example")).toThrow(
        new RegExp(`still contains unconverted legacy app_task_receipts rows \\(Task ${expectedId}\\)`),
      );
      const checkDb = openDatabase(path);
      try {
        // Verify ensureTaskResourceSchema() did not delete the mismatched row
        expect(
          checkDb.prepare("SELECT receipt_id FROM app_task_receipts WHERE app_id = 'example' AND receipt_id = ?").get(expectedId),
        ).toEqual({ receipt_id: expectedId });
        expect(() => AppTaskResourceStore.activeFromDb(checkDb, "example")).toThrow(
          new RegExp(`still contains unconverted legacy app_task_receipts rows \\(Task ${expectedId}\\)`),
        );
        expect(() => AppTaskResourceStore.inspectFromDb(checkDb, "example")).toThrow(
          new RegExp(`still contains unconverted legacy app_task_receipts rows \\(Task ${expectedId}\\)`),
        );
        expect(
          () =>
            new HumanTaskService(checkDb, {
              snapshot: () => ({ id: "v4", generation: 1, entries: [] }),
            }),
        ).toThrow(new RegExp(`still contains unconverted legacy app_task_receipts rows \\(Task ${expectedId}\\)`));
        checkDb.prepare("DELETE FROM app_task_receipts WHERE app_id = 'example' AND receipt_id = ?").run(expectedId);
      } finally {
        checkDb.close();
      }
    }

    const freshStore = open();
    try {
      expect(() =>
        freshStore.bootstrapSnapshot(
          {
            ...fixture(),
            receipts: {
              "receipt-only": { metadata: { id: "receipt-only", generation: 1, resourceVersion: 1 }, specHash: "missing" },
            },
          } as unknown as TaskTree,
          "seed:receipt-only",
        ),
      ).toThrow(/snapshot still contains unconverted legacy completion receipts/);
      expect(() =>
        freshStore.bootstrapSnapshot(
          {
            ...fixture(),
            receipts: {
              normal: { metadata: { id: "normal", generation: 1, resourceVersion: 1 }, specHash: "missing" },
            },
          } as unknown as TaskTree,
          "seed:superseded-by-receipt",
        ),
      ).toThrow(/snapshot still contains unconverted legacy completion receipts/);
      expect(() =>
        freshStore.bootstrapSnapshot(
          {
            ...fixture(),
            attempts: {
              "receipt:mismatch": {
                metadata: { id: "receipt:mismatch", resourceVersion: 1 },
                taskId: "normal",
                taskGeneration: 1,
                specHash: "hash-one",
                owner: "owner",
                handler: "agent:owner",
                runtimeId: "retired:task-receipt",
                state: "completed",
                summary: "Converted outcome",
                startedAt: new Date(10).toISOString(),
                finishedAt: new Date(10).toISOString(),
              },
            },
            receipts: {
              normal: { metadata: { id: "normal", generation: 2, resourceVersion: 1 }, specHash: "hash-one" },
            },
          } as unknown as TaskTree,
          "seed:gen-mismatch",
        ),
      ).toThrow(/snapshot still contains unconverted legacy completion receipts \(normal\)/);
      expect(() =>
        freshStore.bootstrapSnapshot(
          {
            ...fixture(),
            attempts: {
              "receipt:mismatch": {
                metadata: { id: "receipt:mismatch", resourceVersion: 1 },
                taskId: "normal",
                taskGeneration: 1,
                specHash: "hash-one",
                owner: "owner",
                handler: "agent:owner",
                runtimeId: "retired:task-receipt",
                state: "completed",
                summary: "Converted outcome",
                startedAt: new Date(10).toISOString(),
                finishedAt: new Date(10).toISOString(),
              },
            },
            receipts: {
              normal: { metadata: { id: "normal", generation: 1, resourceVersion: 1 }, specHash: "hash-two" },
            },
          } as unknown as TaskTree,
          "seed:hash-mismatch",
        ),
      ).toThrow(/snapshot still contains unconverted legacy completion receipts \(normal\)/);
      expect(freshStore.isActive()).toBeFalse();
    } finally {
      freshStore.close();
    }
  });

  it("projects loaded App concurrency without changing it when the value is unchanged", () => {
    const root = mkdtempSync(join(tmpdir(), "app-task-config-"));
    roots.push(root);
    const store = AppTaskResourceStore.openStandalone(join(root, "tasks.sqlite"), "example");
    store.bootstrapSnapshot({ project: "example", resources: {} }, "seed:empty");

    const before = store.revision();
    store.setConfiguredMaxConcurrent(4);
    expect(store.configuredMaxConcurrent()).toBe(4);
    expect(store.revision()).toBe(before + 1);

    store.setConfiguredMaxConcurrent(4);
    expect(store.revision()).toBe(before + 1);
    expect(() => store.setConfiguredMaxConcurrent(0)).toThrow("positive safe integer");
    store.close();
  });

  it("does not overwrite existing resource authority during bootstrap", () => {
    const store = open();
    const tree = fixture();
    store.bootstrapSnapshot(tree, "initial-revision");
    const seed = fixture();
    seed.project_lifecycle = "active";

    expect(() => store.bootstrapSnapshot(seed, "seed:revision-1")).toThrow("existing resources authority");
    expect(store.sourceRevision()).toBe("initial-revision");
    expect(store.isActive()).toBeTrue();
    store.close();
  });

  it("updates one fenced task and exposes due work through the index", () => {
    const store = open();
    const tree = fixture();
    store.bootstrapSnapshot(tree, "revision-1");
    const next = structuredClone(tree.resources!.normal!);
    next.metadata.resourceVersion = 2;
    next.status.observedGeneration = 1;
    next.status.updatedAt = "2026-08-21T00:01:00.000Z";

    expect(
      store.replaceTask({
        expectedResourceVersion: 1,
        resource: next,
        ready: false,
        nextCheckAt: 100,
      }),
    ).toBeTrue();
    expect(store.replaceTask({ expectedResourceVersion: 1, resource: next, ready: true })).toBeFalse();
    expect(store.readTask("human")).toEqual(tree.resources?.human);
    expect(store.listRecoveryCandidates(100).items.map((entry) => entry.taskId)).toContain("normal");
    expect(store.nextDueAt()).toBe(100);
    store.close();
  });

  it("updates the private recovery index without invalidating the canonical snapshot", () => {
    const store = open();
    store.bootstrapSnapshot(fixture(), "revision-1");
    const revision = store.revision();

    expect(store.setRecoveryState("normal", { ready: true, changed: false, nextCheckAt: null })).toBeTrue();

    expect(store.revision()).toBe(revision);
    expect(store.listRecoveryCandidates().items).toContainEqual(
      expect.objectContaining({ taskId: "normal", ready: true, changed: false }),
    );
    expect(store.setRecoveryState("normal", { ready: true, changed: false, nextCheckAt: null })).toBeFalse();
    store.close();
  });

  it("pages through every indexed recovery candidate", () => {
    const store = open();
    store.bootstrapSnapshot(fixture(), "revision-1", ["human"]);

    const first = store.listRecoveryCandidates(Date.now() + 10_000, 2);
    const second = store.listRecoveryCandidates(Date.now() + 10_000, 2, first.nextCursor ?? undefined);
    expect(first.nextCursor).not.toBeNull();
    expect([...first.items, ...second.items].map((entry) => entry.taskId)).toEqual(["human", "active", "normal"]);
    expect(second.nextCursor).toBeNull();
    store.close();
  });

  it.each(["equal", "backward"])(
    "keeps canonical attempt references inside bounded history with %s timestamps",
    (clock) => {
      const store = open();
      try {
        const tree = fixture();
        const current = tree.attempts!["attempt-1"]!;
        const accepted = structuredClone(current);
        accepted.metadata.id = "accepted-previous";
        accepted.state = "completed";
        accepted.summary = "Previous accepted facts";
        delete accepted.lease;
        delete accepted.sessionId;
        tree.attempts![accepted.metadata.id] = accepted;
        tree.resources!.active!.status.observedAttemptId = accepted.metadata.id;
        for (let index = 0; index < 20; index++) {
          const historical = structuredClone(accepted);
          historical.metadata.id = `z-history-${index.toString().padStart(2, "0")}`;
          historical.startedAt = clock === "equal" ? current.startedAt : "2026-08-22T00:00:00.000Z";
          tree.attempts![historical.metadata.id] = historical;
        }
        store.bootstrapSnapshot(tree, "fixture");
        const context = store.readTaskContext({ taskIds: ["active"] });
        expect(Object.keys(context.attempts!)).toHaveLength(16);
        expect(context.attempts![current.metadata.id]).toEqual(current);
        expect(context.attempts![accepted.metadata.id]).toEqual(accepted);
        expect(context.attempts!["z-history-19"]).toBeDefined();
        expect(context.attempts!["z-history-00"]).toBeUndefined();
        expect(store.readTaskContext({ taskIds: ["active"] }, { includeHistory: false }).attempts).toEqual({});
      } finally {
        store.close();
      }
    },
  );

  it("reads a bounded task context without pulling unrelated App history", () => {
    const store = open();
    const tree = fixture();
    tree.resources!.human!.status.response = "unrelated".repeat(100_000);
    for (let index = 0; index < 40; index += 1) {
      tree.groups![`unrelated-${index}`] = {
        id: `unrelated-${index}`,
        parent_id: null,
        goal: "history".repeat(1_000),
      };
      const attempt = structuredClone(tree.attempts!["attempt-1"]!);
      attempt.metadata.id = `normal-history-${index}`;
      attempt.taskId = "normal";
      attempt.state = "completed";
      attempt.startedAt = new Date(Date.parse("2026-08-20T00:00:00.000Z") + index).toISOString();
      delete attempt.lease;
      delete attempt.sessionId;
      tree.attempts![attempt.metadata.id] = attempt;
    }
    store.bootstrapSnapshot(tree, "revision-1");
    // Attempt IDs are unique within an App, not across Apps.
    const otherTree = structuredClone(tree);
    otherTree.project = "other";
    for (const attempt of Object.values(otherTree.attempts!)) attempt.summary = "Other App";
    AppTaskResourceStore.fromDb(store.db, "other").bootstrapSnapshot(otherTree, "revision-1");

    const context = store.readTaskContext({ taskIds: ["normal"] });
    expect(Object.keys(context.resources ?? {})).toEqual(["normal"]);
    expect(context.resources?.human).toBeUndefined();
    expect(context.resources?.active).toBeUndefined();
    expect(Object.keys(context.groups ?? {})).toEqual(["project"]);
    expect(Object.keys(context.attempts ?? {}).sort()).toEqual(
      Array.from({ length: 16 }, (_, index) => `normal-history-${index + 24}`),
    );
    const combined = store.readTaskContext({ taskIds: ["normal", "active"] });
    expect(combined.attempts).toEqual({ ...context.attempts, "attempt-1": tree.attempts!["attempt-1"] });
    for (const [id, attempt] of Object.entries(combined.attempts!)) expect(attempt).toEqual(tree.attempts![id]);
    const currentOnly = store.readTaskContext({ taskIds: ["active"] }, { includeHistory: false });
    expect(Object.keys(currentOnly.attempts ?? {})).toEqual([]);
    expect(currentOnly.resources?.active?.status.currentAttemptId).toBe("attempt-1");
    store.close();
  });

  it("loads an explicitly requested root group before the App has any task resources", () => {
    const store = open();
    const tree = fixture();
    tree.resources = {};
    tree.attempts = {};
    tree.taskTriggers = {};
    store.bootstrapSnapshot(tree, "revision-1");

    const context = store.readTaskContext({ taskIds: ["first-request", "project"] });

    expect(context.groups).toEqual({
      project: { id: "project", parent_id: null },
    });
    expect(context.resources).toEqual({});
    store.close();
  });

  it("indexes mechanical Condition recovery independently of a legacy review interval", () => {
    const root = mkdtempSync(join(tmpdir(), "may-task-resource-due-"));
    roots.push(root);
    const appDir = join(root, "resource-due.app");
    mkdirSync(appDir, { recursive: true });
    const store = AppTaskResourceStore.openStandalone(join(root, "host.sqlite"), "example");
    const tree = fixture();
    delete tree.resources?.active;
    delete tree.attempts?.["attempt-1"];
    delete tree.taskTriggers?.human;
    tree.resources!.human!.status.observedGeneration = 1;
    store.bootstrapSnapshot(tree, "revision-1");
    const config: AppTaskContext = {
      appDir,
      projectDir: root,
      agent: "may",
      maxConcurrent: 2,
      resourceStore: store,
    };
    recordAppTaskTrigger(config, "normal", { type: "example.changed", eventId: 92 });
    const claim = claimObservedAppTask(config, {
      taskId: "normal",
      appAgent: "may",
      handler: "agent",
      isAgentRunnable: () => true,
    });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    const before = Date.now();
    expect(
      deferAppTask(config, claim, {
        disposition: "waiting",
        summary: "check again later",
        conditions: [
          {
            id: "example:later",
            type: "example.completed",
            subject: "example:later",
            expected: "done",
            owner: "app:example-observer",
          },
        ],
      }).status,
    ).toBe("applied");
    const dueAt = store.nextDueAt();
    expect(dueAt).toBeGreaterThanOrEqual(before + 300_000);
    expect(dueAt).toBeLessThanOrEqual(Date.now() + 300_000);
    expect(store.readConditionRoutes("example.completed")).toEqual([expect.objectContaining({ taskIds: ["normal"] })]);
    expect(store.readConditionRoutesForAllApps("example.completed")).toEqual([
      expect.objectContaining({ appId: "example", taskIds: ["normal"] }),
    ]);
    expect(store.readConditionRoutesForAllApps("example.completed", ["example:later"])).toEqual([
      expect.objectContaining({ appId: "example", taskIds: ["normal"] }),
    ]);
    expect(store.readConditionRoutesForAllApps("example.completed", ["example:other"])).toEqual([]);
    expect(store.readTaskConditions("normal")).toEqual([
      expect.objectContaining({
        metadata: expect.objectContaining({ id: "example:later" }),
        spec: expect.objectContaining({ type: "example.completed", expected: "done" }),
      }),
    ]);
    expect(readRuntimeTaskView({ taskStateConfig: config }, "normal")).toMatchObject({
      id: "normal",
      conditions: [expect.objectContaining({ id: "example:later", type: "example.completed", expected: "done" })],
    });
    expect(listRuntimeTaskViews({ taskStateConfig: config }, { status: ["waiting"] }).items[0]).not.toHaveProperty(
      "conditions",
    );
    expect(store.readConditionRoutes("unrelated.event")).toEqual([]);

    const queued: string[] = [];
    const scheduler = new AppTaskRecoveryScheduler({
      source: store,
      enqueue: (taskId) => queued.push(taskId),
      now: () => dueAt! + 1,
    });
    expect(scheduler.recover()).toBe(1);
    expect(queued).toEqual(["normal"]);
    scheduler.close();
    store.close();
  });

  it("repairs obsolete Condition indexes after restart without bypassing backoff", () => {
    const root = mkdtempSync(join(tmpdir(), "may-condition-recovery-"));
    roots.push(root);
    const path = join(root, "host.sqlite");
    let store = AppTaskResourceStore.openStandalone(path, "example");
    const now = Date.now();
    const retryAt = now + 3_600_000;
    const earlyAt = now + 60_000;
    const indexes: Record<string, number | null> = {
      missing: null,
      late: now + 86_400_000,
      early: earlyAt,
      overdue: now - 1,
      retry: retryAt,
      "retry-missing": null,
      closed: null,
      satisfied: null,
      "no-condition": null,
      cancelled: null,
    };
    const tree: TaskTree = { project: "example", resources: {}, conditions: {} };
    for (const id of Object.keys(indexes)) {
      const task = resource(id, id === "closed" ? "converged" : "waiting");
      task.status.observedGeneration = 1;
      if (id.startsWith("retry")) task.status.executionRetryAt = retryAt;
      if (id === "early") task.status.reviewAt = earlyAt;
      if (id !== "no-condition") {
        task.status.conditionIds = [id];
        tree.conditions![id] = {
          metadata: { id, generation: 1, resourceVersion: 1 },
          spec: { type: "example.completed", subject: `example:${id}`, expected: true },
          status: { observedGeneration: 1, state: id === "satisfied" ? "true" : "unknown" },
        };
      }
      tree.resources![id] = task;
    }
    tree.cancellations = {
      cancelled: {
        appId: "example",
        taskId: "cancelled",
        generation: 1,
        resourceVersion: 1,
        outcome: "finish cancelled",
        reason: "Owner stopped work",
        summary: "Stopped",
        cancelledAt: new Date(now).toISOString(),
      },
    };
    try {
      store.bootstrapSnapshot(tree, "legacy-indexes");
      for (const [id, index] of Object.entries(indexes)) {
        // Recreate legacy derived rows, including a missing retry index.
        store.db
          .prepare("UPDATE app_tasks SET next_check_at = ? WHERE app_id = ? AND task_id = ?")
          .run(index, "example", id);
      }
      const before = store.readTaskContext({ taskIds: Object.keys(indexes) });
      store.close();
      store = AppTaskResourceStore.openStandalone(path, "example");
      expect(store.repairWaitingConditionRecovery(now)).toBe(3);
      expect(store.readTaskContext({ taskIds: Object.keys(indexes) })).toEqual(before);
      const actual = store.db
        .prepare("SELECT task_id, next_check_at FROM app_tasks WHERE app_id = ?")
        .all("example") as Array<{ task_id: string; next_check_at: number | null }>;
      expect(Object.fromEntries(actual.map((row) => [row.task_id, row.next_check_at]))).toEqual({
        ...indexes,
        missing: now,
        late: now,
        "retry-missing": retryAt,
      });
      expect(store.repairWaitingConditionRecovery(now)).toBe(0);
    } finally {
      store.close();
    }
  });

  it("routes only open Conditions owned by live waiting or running tasks", () => {
    const store = open();
    const tree = fixture();
    const completed = resource("completed", "converged");
    completed.status.conditionIds = ["completed-condition"];
    const satisfied = resource("satisfied", "waiting");
    satisfied.status.conditionIds = ["satisfied-condition"];
    tree.resources = { ...tree.resources, completed, satisfied };
    tree.conditions = {
      "completed-condition": {
        metadata: { id: "completed-condition", generation: 1, resourceVersion: 1 },
        spec: { type: "pipeline-run.state", subject: "pipeline-run:1", expected: "completed" },
        status: { observedGeneration: 0, state: "unknown" },
      },
      "satisfied-condition": {
        metadata: { id: "satisfied-condition", generation: 1, resourceVersion: 1 },
        spec: { type: "pipeline-run.state", subject: "pipeline-run:2", expected: "completed" },
        status: { observedGeneration: 1, state: "true" },
      },
    };
    store.bootstrapSnapshot(tree, "revision-1");

    expect(store.readConditionRoutes("pipeline-run.state")).toEqual([]);
    store.close();
  });

  it("does not treat an unchanged running attempt as a fresh wake", () => {
    const store = open();
    store.bootstrapSnapshot(fixture(), "revision-1");
    const active = store.listRecoveryCandidates(Date.now() + 10_000).items.find((entry) => entry.taskId === "active");
    expect(active).toMatchObject({ ready: false, changed: false });
    store.close();
  });

  it("fences competing connections and retains the accepted transition after reopening", () => {
    const store = open();
    const databasePath = join(roots.at(-1)!, "host.sqlite");
    const tree = fixture();
    store.bootstrapSnapshot(tree, "revision-1");
    const first = structuredClone(tree.resources!.normal!);
    first.metadata.resourceVersion = 2;
    first.status.summary = "first";
    const second = structuredClone(tree.resources!.normal!);
    second.metadata.resourceVersion = 2;
    second.status.summary = "second";

    const peer = AppTaskResourceStore.openStandalone(databasePath, "example");
    try {
      expect(
        store.commit({
          fences: [{ taskId: "normal", generation: 1, resourceVersion: 1, currentAttemptId: null }],
          tasks: [{ resource: first, ready: false }],
        }),
      ).toBeTrue();
      expect(
        peer.commit({
          fences: [{ taskId: "normal", generation: 1, resourceVersion: 1, currentAttemptId: null }],
          tasks: [{ resource: second, ready: false }],
        }),
      ).toBeFalse();
      expect(peer.readTask("normal")).toEqual(first);
    } finally {
      peer.close();
      store.close();
    }

    // Reopen only after both connections close; no surviving connection can
    // supply the accepted state or its stale-write fence.
    const reopened = AppTaskResourceStore.openStandalone(databasePath, "example");
    try {
      expect(reopened.readTask("normal")).toEqual(first);
      expect(
        reopened.commit({
          fences: [{ taskId: "normal", generation: 1, resourceVersion: 1, currentAttemptId: null }],
          tasks: [{ resource: second, ready: false }],
        }),
      ).toBeFalse();
    } finally {
      reopened.close();
    }
  });

  it("rejects a stale transition at commit without replacing the accepted snapshot", () => {
    const store = open();
    store.bootstrapSnapshot(fixture(), "revision-1");
    const config: AppTaskContext = {
      appDir: roots.at(-1)!,
      projectDir: roots.at(-1)!,
      agent: "test",
      maxConcurrent: 2,
      resourceStore: store,
    };
    try {
      const accepted = readTaskSnapshot(config);
      const stale = structuredClone(accepted);
      for (const [tree, summary] of [
        [accepted, "accepted"],
        [stale, "stale"],
      ] as const) {
        const resource = tree.resources!.normal!;
        resource.metadata.resourceVersion += 1;
        resource.status.summary = summary;
      }
      const commit = (tree: TaskTree) =>
        commitTaskMutation(config, tree, {
          resourceMutation: {
            fences: [{ taskId: "normal", generation: 1, resourceVersion: 1, currentAttemptId: null }],
            tasks: [{ resource: tree.resources!.normal!, ready: false }],
          },
        });
      commit(accepted);
      expect(() => commit(stale)).toThrow(ResourceTaskMutationStaleError);
      expect(store.readTask("normal")?.status.summary).toBe("accepted");
      expect(readTaskSnapshot(config).resources!.normal!.status.summary).toBe("accepted");
    } finally {
      store.close();
    }
  });

  it("persists an exact configured mutation without recreating whole-App JSON", () => {
    const root = mkdtempSync(join(tmpdir(), "may-task-resource-config-"));
    roots.push(root);
    const appDir = join(root, "resource-test.app");
    mkdirSync(appDir, { recursive: true });
    const store = AppTaskResourceStore.openStandalone(join(root, "host.sqlite"), "example");
    store.bootstrapSnapshot(fixture(), "revision-1");
    const config: AppTaskContext = {
      appDir,
      projectDir: root,
      agent: "test",
      maxConcurrent: 2,
      resourceStore: store,
    };
    const tree = readTaskSnapshot(config);
    const next = tree.resources!.normal!;
    next.metadata.resourceVersion += 1;
    next.status.summary = "resource local";

    commitTaskMutation(config, tree, {
      resourceMutation: {
        fences: [{ taskId: "normal", resourceVersion: 1 }],
        tasks: [{ resource: next, ready: false }],
      },
    });

    expect(store.readTask("normal")?.status.summary).toBe("resource local");
    expect(existsSync(join(appDir, ".state", "tasks", "state.json"))).toBeFalse();
    expect(readRuntimeTaskView({ taskStateConfig: config }, "normal")).toMatchObject({
      id: "normal",
      summary: "resource local",
    });
    expect(listRuntimeTaskViews({ taskStateConfig: config }, { limit: 2 }).items.map((item) => item.id)).toEqual([
      "active",
      "human",
    ]);
    store.setProjectLifecycle("paused");
    expect(store.projectLifecycle()).toBe("paused");
    expect(existsSync(join(appDir, ".state", "tasks", "state.json"))).toBeFalse();
    store.close();
  });

  it.each(["trigger", "condition"])("fences a stale Task write after a newer %s wake", (ingress) => {
    const store = open();
    store.bootstrapSnapshot(fixture(), "revision-1");
    const config: AppTaskContext = {
      appDir: "/fixture/example.app",
      projectDir: "/fixture",
      agent: "may",
      maxConcurrent: 2,
      resourceStore: store,
    };
    const claim = claimObservedAppTask(config, { taskId: "normal", appAgent: "may", handler: "agent" });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    deferAppTask(config, claim, {
      disposition: "waiting",
      summary: "Wait for review",
      facts: [],
      conditions: [
        {
          id: "review",
          type: "review.completed",
          subject: "task:review",
          expected: "done",
          owner: "human",
        },
      ],
    });
    const stale = store.readTask("normal")!;
    const event = { type: "review.completed", taskId: "review", state: "done", overrideWait: true };
    if (ingress === "trigger") recordAppTaskTrigger(config, "normal", event);
    else trackAppTaskConditionEventForTasks(config, event, ["normal"]);
    try {
      expect(store.readTrigger("normal")).not.toBeNull();
      expect(
        store.replaceTask({ expectedResourceVersion: stale.metadata.resourceVersion, resource: stale, ready: false }),
      ).toBeFalse();
      expect(store.readTrigger("normal")).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it.each(["claim", "completion"])("preserves same-spec input admitted during a stale %s write", (transition) => {
    const root = mkdtempSync(join(tmpdir(), "may-task-admission-race-"));
    roots.push(root);
    const path = join(root, "host.sqlite");
    const store = AppTaskResourceStore.openStandalone(path, "example");
    store.bootstrapSnapshot(fixture(), "initial");
    const other = AppTaskResourceStore.openStandalone(path, "example");
    const config: AppTaskContext = {
      appDir: root, projectDir: root, agent: "may", maxConcurrent: 2, resourceStore: store,
    };
    const admit = (resourceStore: AppTaskResourceStore, id: string) => admitTaskInput({ ...config, resourceStore }, {
      appId: "example",
      attachment: { kind: "existing", taskId: "normal" },
      idempotencyKey: `task:${id}`,
      inputContext: { id, source: { kind: "app", id: "example" }, input: { kind: "review", data: {} } },
    });
    const claim = () => {
      const result = claimObservedAppTask(config, { taskId: "normal", appAgent: "may", handler: "agent" });
      if (result.kind !== "claimed") throw new Error(`expected claim, got ${result.kind}`);
      return result;
    };
    try {
      admit(store, "first");
      const first = transition === "completion" ? claim() : undefined;
      const before = store.readTask("normal")!;
      const commit = store.commit.bind(store);
      let injected = false;
      store.commit = (mutation) => {
        if (!injected) { injected = true; admit(other, "second"); }
        return commit(mutation);
      };
      try {
        expect(() => first ? completeAppTask(config, first, { summary: "First reviewed" }) : claim()).toThrow("stale fence");
      } finally {
        store.commit = commit;
      }
      const current = store.readTask("normal")!;
      expect(current.metadata.generation).toBe(before.metadata.generation);
      expect(current.status.currentAttemptId).toBe(before.status.currentAttemptId);
      expect(current.metadata.resourceVersion).toBeGreaterThan(before.metadata.resourceVersion);
      expect(store.readTrigger("normal")?.events?.map(({ event }) => event.data?.idempotencyKey)).toContain("task:second");

      // Retrying the state transition reads current input; it need not rerun a worker.
      if (first) expect(completeAppTask(config, first, { summary: "First reviewed" }).status).toBe("applied");
      const next = claim();
      expect(next.events.map(({ event }) => event.data?.idempotencyKey)).toEqual(
        first ? ["task:second"] : ["task:first", "task:second"],
      );
      expect(completeAppTask(config, next, { summary: "Assigned input reviewed" }).status).toBe("applied");
    } finally {
      store.close();
      other.close();
    }
    const reopened = AppTaskResourceStore.openStandalone(path, "example");
    try {
      expect(readAppTaskAdmissionOutcome({ resourceStore: reopened }, "normal", "task:first")?.state).toBe("converged");
      expect(readAppTaskAdmissionOutcome({ resourceStore: reopened }, "normal", "task:second")?.state).toBe("converged");
      expect(reopened.readTrigger("normal")).toBeNull();
    } finally {
      reopened.close();
    }
  });

  it("records and claims one resource-backed task without whole-App persistence", () => {
    const root = mkdtempSync(join(tmpdir(), "may-task-resource-claim-"));
    roots.push(root);
    const appDir = join(root, "resource-claim.app");
    mkdirSync(appDir, { recursive: true });
    const store = AppTaskResourceStore.openStandalone(join(root, "host.sqlite"), "example");
    const tree = fixture();
    delete tree.resources?.active;
    delete tree.attempts?.["attempt-1"];
    store.bootstrapSnapshot(tree, "revision-1");
    const config: AppTaskContext = {
      appDir,
      projectDir: root,
      agent: "may",
      maxConcurrent: 2,
      resourceStore: store,
    };

    expect(recordAppTaskTrigger(config, "normal", { type: "example.changed", eventId: 91 })).toEqual({
      kind: "recorded",
    });
    const claim = claimObservedAppTask(config, {
      taskId: "normal",
      appAgent: "may",
      handler: "agent",
      isAgentRunnable: () => true,
    });

    expect(claim.kind).toBe("claimed");
    if (claim.kind !== "claimed") throw new Error("expected claim");
    expect(store.readTask("normal")?.status.currentAttemptId).toBe(claim.attemptId);
    expect(store.readAttempt(claim.attemptId)?.state).toBe("running");
    expect(store.readTrigger("normal")).toBeNull();
    expect(completeAppTask(config, claim, { summary: "resource task complete", facts: ["test"] }).status).toBe(
      "applied",
    );
    expect(store.readTask("normal")?.status.phase).toBe("converged");
    expect(store.readAttempt(claim.attemptId)?.state).toBe("completed");
    expect(store.readAttempt(claim.attemptId)?.acceptedResult?.summary).toBe("resource task complete");
    expect(store.readCancellation("normal")).toBeNull();
    expect(
      observeAppTaskIntent(config, {
        appAgent: "may",
        admissionKey: "new-task-admission",
        intent: {
          id: "new-task",
          parentId: "project",
          outcome: "handle new task",
          acceptance: ["done"],
        },
      }),
    ).toMatchObject({ kind: "observed", taskId: "new-task", generation: 1 });
    expect(store.readTask("new-task")?.spec.outcome).toBe("handle new task");
    expect(store.readSnapshot().appTaskAdmissions?.["new-task-admission"]?.taskId).toBe("new-task");
    expect(existsSync(join(appDir, ".state", "tasks", "state.json"))).toBeFalse();
    store.close();
  });

  it("admits the first task into an active resource-backed App", () => {
    const root = mkdtempSync(join(tmpdir(), "may-task-resource-first-admission-"));
    roots.push(root);
    const appDir = join(root, "resource-first-admission.app");
    mkdirSync(appDir, { recursive: true });
    const store = AppTaskResourceStore.openStandalone(join(root, "host.sqlite"), "example");
    const tree = fixture();
    tree.resources = {};
    tree.attempts = {};
    tree.taskTriggers = {};
    store.bootstrapSnapshot(tree, "revision-1");
    const config: AppTaskContext = {
      appDir,
      projectDir: root,
      agent: "may",
      maxConcurrent: 2,
      resourceStore: store,
    };

    expect(
      observeAppTaskIntent(config, {
        appAgent: "may",
        admissionKey: "first-request-admission",
        intent: {
          id: "first-request",
          parentId: "project",
          outcome: "handle the first request",
          acceptance: ["done"],
        },
      }),
    ).toMatchObject({ kind: "observed", taskId: "first-request", generation: 1 });
    expect(store.readTask("first-request")?.spec.outcome).toBe("handle the first request");
    expect(store.readSnapshot().appTaskAdmissions?.["first-request-admission"]?.taskId).toBe("first-request");
    store.close();
  });

  it("retires a durable dependency wait and atomically indexes its completion wake", () => {
    const root = mkdtempSync(join(tmpdir(), "may-task-resource-dependency-"));
    roots.push(root);
    const appDir = join(root, "resource-dependency.app");
    mkdirSync(appDir, { recursive: true });
    const store = AppTaskResourceStore.openStandalone(join(root, "host.sqlite"), "example");
    const tree = fixture();
    const dependency = resource("dependency");
    const dependent = resource("dependent");
    dependent.spec.dependsOn = [dependency.metadata.id];
    tree.resources = { dependency, dependent };
    tree.attempts = {};
    tree.taskTriggers = {};
    store.bootstrapSnapshot(tree, "revision-1");
    const config: AppTaskContext = {
      appDir,
      projectDir: root,
      agent: "may",
      maxConcurrent: 2,
      resourceStore: store,
    };

    expect(
      claimObservedAppTask(config, {
        taskId: dependent.metadata.id,
        appAgent: "may",
        handler: "agent",
        isAgentRunnable: () => true,
      }),
    ).toMatchObject({
      kind: "waiting",
      dependencyIds: [dependency.metadata.id],
    });
    expect(store.listRecoveryCandidates().items.map((entry) => entry.taskId)).not.toContain(dependent.metadata.id);

    const claim = claimObservedAppTask(config, {
      taskId: dependency.metadata.id,
      appAgent: "may",
      handler: "agent",
      isAgentRunnable: () => true,
    });
    expect(claim.kind).toBe("claimed");
    if (claim.kind !== "claimed") throw new Error("expected dependency claim");
    expect(completeAppTask(config, claim, { summary: "dependency complete", facts: ["test"] })).toMatchObject({
      status: "applied",
      dependentTaskIds: [dependent.metadata.id],
    });
    expect(store.listRecoveryCandidates().items).toContainEqual(
      expect.objectContaining({ taskId: dependent.metadata.id, ready: true }),
    );
    store.close();
  });

  it("stamps App-only creator provenance on new-app-seed so seeded coordination Tasks satisfy matchesTaskCoordination", () => {
    const store = open();
    const coordTask = resource("runtime/coord", "pending");
    coordTask.spec.workflow = "coord-wf";
    const tree: TaskTree = {
      project: "example",
      resources: { "runtime/coord": coordTask },
    };
    store.bootstrapSnapshot(tree, "seed:coord", [], "new-app-seed");
    const saved = store.readTask("runtime/coord")!;
    expect(saved.metadata.creator).toEqual({ appId: "example" });
  });
});
