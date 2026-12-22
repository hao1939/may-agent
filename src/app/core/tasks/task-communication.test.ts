import { createAssistantMessageEventStream, type ToolCall } from "@earendil-works/pi-ai";
import {
  Type,
  defineApp,
  type AppDefinition,
  type AppTaskPolicy,
  type TaskAttempt,
  type TaskChangeReceipt,
  type TaskCommunication,
  type TaskExecutor,
} from "@may-agent/sdk/app";
import { expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { usageReply } from "../../../../test/fixtures/execution-usage.js";
import { fakeModel } from "../../../../test/fixtures/model.js";
import { createAgentRun } from "@may-agent/sdk/runtime";
import { DbWriter } from "../../../lib/db-writer.js";
import { SubagentManager } from "../../../lib/manager.js";
import { closeDb, getDb } from "../../../lib/db/connection.js";
import { createTaskAgentRunner } from "../../adapters/executors/managed-agent.js";
import { startAppInboxRuntime } from "../../composition/app-inbox-runtime.js";
import { AppRegistry } from "../apps/registry.js";
import { EventBus, type AgentEvent } from "../events/bus.js";
import { getAppInboxItem, listAppInboxItems } from "../state/app-inbox-store.js";
import { AppTaskResourceStore } from "../state/app-task-resource-store.js";
import { readConversationRequest } from "../state/conversation-requests.js";
import {
  createConversationTopic,
  listAppConversationMessages,
  readConversationInputTopicId,
  readConversationMessageTopicId,
} from "../state/conversations.js";
import { createAppTaskCapability } from "./app-task-capability.js";
import { appTaskContext, observeAppTaskIntent } from "./app-task-reconciler.js";
import {
  closeInstalledAppTaskRuntimes,
  installAppTaskRuntimes,
  reconcileLoadedAppTaskOnce,
  stopLoadedConversationTurn,
} from "./app-task-runtime.js";
import { makeTaskRetryDue } from "./app-task-test-support.js";
import type { TaskAgentInput } from "./execution.js";
import type { TaskWorkspaces } from "./workspace.js";

async function fixture(
  execute: TaskExecutor,
  conversationMode?: "task",
  beforeAgent?: (input: TaskAgentInput) => Promise<void>,
  managedAgents?: ReturnType<typeof createTaskAgentRunner>,
  taskPolicy?: AppTaskPolicy,
  runtimeOptions?: { workspace?: AppDefinition["workspace"]; workspaces?: TaskWorkspaces; executor?: "agent" },
) {
  const root = (managedAgents as { persistDir?: string } | undefined)?.persistDir ?? mkdtempSync(join(tmpdir(), "task-communication-"));
  const appDir = join(root, "sample.app");
  mkdirSync(join(appDir, "tasks"), { recursive: true });
  writeFileSync(
    join(appDir, "tasks/seed.json"),
    JSON.stringify({ root_task_id: "root", groups: { root: { id: "root", parent_id: null } } }),
  );
  const app = defineApp({
    ...(conversationMode
      ? { conversation: { mode: conversationMode, inputKinds: ["message"], conversationId: "discussion" } }
      : {}),
    id: "sample",
    agent: "owner",
    ...(runtimeOptions?.workspace ? { workspace: runtimeOptions.workspace } : {}),
    version: 1,
    inputSchema: Type.Object({ kind: Type.String(), data: Type.Unknown() }),
    task: ({ input }) => ({
      kind: "desired",
      intent: {
        id: input.kind === "review" ? "reviewer" : "work",
        parentId: "root",
        agent: input.kind === "review" ? "reviewer" : "owner",
        executor: runtimeOptions?.executor ?? "fixture",
        outcome: input.kind === "review" ? "Review the contribution" : "Handle the ask",
        acceptance: ["Address accepted requirements"],
      },
    }),
    tasks: { maxConcurrent: 2, ...taskPolicy },
  });
  let db = getDb(root);
  let bus = new EventBus();
  let inbox: Awaited<ReturnType<typeof startAppInboxRuntime>>;
  let store: AppTaskResourceStore;
  const registry = new AppRegistry(async () => [{ appDir, definition: app }]);
  await registry.reload();
  const open = async () => {
    const writer = new DbWriter(root);
    bus.setPersistenceSubscriber(writer.handler);
    bus.setDeliveryRecorder(writer.recordDelivery);
    await installAppTaskRuntimes(
      {
        projectRoot: root,
        projectsRoot: root,
        persistDir: root,
        bus,
        appRegistrySnapshot: registry.snapshot(),
        executors: { fixture: execute },
        workspaces: runtimeOptions?.workspaces,
        agents: {
          available: (agent) => managedAgents?.available(agent) ?? true,
          prepare: async (input) => managedAgents?.prepare(input) ?? true,
          role: (agent) => managedAgents?.role(agent) ?? { agent: "owner", instructions: "Handle input" },
          snapshot() {
            return this;
          },
          async execute(input) {
            const { attempt } = input;
            await beforeAgent?.(input);
            return managedAgents
              ? managedAgents.execute(input)
              : { runId: attempt.attemptId, handlerResult: { ...(await execute(attempt)), actions: [] } };
          },
        },
      },
      { deferRecovery: true },
    );
    store = AppTaskResourceStore.activeFromDb(db, app.id)!;
    const capability = createAppTaskCapability({ bus });
    inbox = await startAppInboxRuntime({
      db,
      bus,
      registry,
      persistDir: root,
      schedulesEnabled: false,
      attachTask: capability.attach,
      readDependency: capability.readDependency,
      admitConversation: capability.admitConversation,
      admitTaskEvent: capability.admitEvent,
      hasTaskTarget: capability.has,
      previewTaskEvent: capability.previewEvent,
      previewTaskEventRoutes: capability.previewEventRoutes,
    });
  };
  await open();
  return {
    appDir,
    get db() {
      return db;
    },
    get bus() {
      return bus;
    },
    get store() {
      return store;
    },
    get inbox() {
      return inbox;
    },
    admit(id: string, kind = "message", conversationId: string | undefined = "discussion", conversationSequence = 1) {
      return inbox.host.admit({
        id,
        appId: "sample",
        source: { kind: "human", id },
        input: { kind, data: { message: id } },
        conversationId,
        ...(conversationId ? { conversationSequence } : {}),
        channel: "telegram",
        channelTargetId: "synthetic-chat",
        channelMessageId: conversationSequence + 6,
      });
    },
    run(taskId = "work") {
      return reconcileLoadedAppTaskOnce({
        bus,
        appId: "sample",
        taskId,
        dispatch: { lane: "human", enqueuedAt: Date.now(), startedAt: Date.now(), readyWaitMs: 0 },
      });
    },
    async useTaskMode() {
      app.conversation = { mode: "task", inputKinds: ["message"], conversationId: "discussion" };
      await registry.reload();
      await this.reopen();
    },
    async reopen() {
      inbox.close();
      await closeInstalledAppTaskRuntimes(bus);
      closeDb(root);
      bus = new EventBus();
      db = getDb(root);
      await open();
    },
    async close() {
      inbox.close();
      await closeInstalledAppTaskRuntimes(bus);
      closeDb(root);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const progress: TaskCommunication = {
  id: "progress",
  inputId: "ask",
  message: "The tests passed; review is still pending.",
};

test.each([
  { route: "mapped", coverLive: true },
  { route: "addressed", coverLive: true },
  { route: "mapped", coverLive: false },
])(
  "$route inbox input reaches a running Task after admission with its exact key (covered: $coverLive)",
  async ({ route, coverLive }) => {
    const received: Array<{ type: string; key: unknown; request: unknown }> = [];
    const delivered = Promise.withResolvers<void>();
    const f = await fixture(async (attempt) => {
      const stop = attempt.onEvent((event) => {
        received.push({
          type: event.type,
          key: event.data.idempotencyKey,
          request: event.data.request,
        });
        delivered.resolve();
      });
      try {
        f.bus.emit({
          type: "app.input.requested",
          source: "fixture",
          owner: "human:requester",
          target: { appId: "sample" },
          data: {
            appId: "sample",
            requestId: "live",
            idempotencyKey: "transport:live",
            source: { kind: "human", id: "requester" },
            ...(route === "addressed" ? { targetTaskId: "work" } : {}),
            input: {
              kind: "message",
              data: { message: "Continue and publish the next change" },
            },
          },
        });
        const deadline = setTimeout(() => delivered.reject(new Error("Admitted input was not delivered")), 1_000);
        try {
          await delivered.promise;
        } finally {
          clearTimeout(deadline);
        }
        expect(received).toEqual([
          {
            type: "app.task.requested",
            key: "task:live",
            request: expect.objectContaining({
              id: "live",
              source: { kind: "human", id: "requester" },
            }),
          },
        ]);
        expect(f.inbox.host.get("live")).toMatchObject({
          status: "handling",
          taskAdmissionKey: "task:live",
        });
        expect(
          f.store.readTaskContext({ taskIds: [], admissionIds: ["task:live"] }).appTaskAdmissions!["task:live"]!
            .resultAttemptId,
        ).toBeUndefined();
        return {
          state: "converged",
          summary: "Applied the addressed requests",
          facts: [],
          inputKeys: coverLive ? ["task:ask", "task:live"] : ["task:ask"],
        };
      } finally {
        stop();
      }
    });
    try {
      f.admit("ask");
      await f.run();
      expect(received).toEqual([
        {
          type: "app.task.requested",
          key: "task:live",
          request: expect.objectContaining({
            id: "live",
            source: { kind: "human", id: "requester" },
          }),
        },
      ]);
      expect(f.store.readTask("work")?.status.executionFailures ?? 0).toBe(0);
      await f.inbox.host.refreshTaskResults("sample", "work");
      expect(f.inbox.host.get("live")?.status).toBe(coverLive ? "done" : "handling");
      expect(f.store.readTask("work")?.metadata.generation).toBe(1);
      await f.reopen();
      expect(f.inbox.host.get("live")?.status).toBe(coverLive ? "done" : "handling");
    } finally {
      await f.close();
    }
  },
);

test("rejected input and failed publication cannot steer; recovery publishes one exact admitted request", async () => {
  const received: string[] = [];
  const delivered = Promise.withResolvers<void>();
  const f = await fixture(async (attempt) => {
    const stop = attempt.onEvent((event) => {
      if (event.type !== "app.task.requested") return;
      received.push(String(event.data.idempotencyKey));
      delivered.resolve();
    });
    const writer = new DbWriter(dirname(f.appDir));
    try {
      const rejected = f.inbox.host.admit({
        id: "rejected",
        appId: "sample",
        targetTaskId: "work",
        targetTaskGeneration: 99,
        source: { kind: "human", id: "requester" },
        input: { kind: "message", data: {} },
      }).item;
      expect(rejected.result?.result).toMatchObject({
        disposition: "admission-rejected",
      });
      expect(
        f.db
          .prepare(
            "SELECT id FROM events WHERE event_type = 'app.task.requested' AND idempotency_key = 'task:rejected'",
          )
          .get(),
      ).toBeFalsy();
      f.bus.setPersistenceSubscriber((event) => {
        if (event.type === "app.task.requested" && event.data.idempotencyKey === "task:retry")
          throw new Error("Publication unavailable");
        return writer.handler(event);
      });
      const retry = f.admit("retry", "message", "discussion", 2).item;
      expect(retry.status).toBe("pending");
      expect(
        f.store.readTaskContext({ taskIds: [], admissionIds: ["task:retry"] }).appTaskAdmissions?.["task:retry"],
      ).toBeUndefined();
      f.bus.setPersistenceSubscriber(writer.handler);
      if (retry.availableAt) setSystemTime(new Date(retry.availableAt));
      f.inbox.host.recoverAdmission("retry");
      const deadline = setTimeout(() => delivered.reject(new Error("Recovered input was not delivered")), 1_000);
      try {
        await delivered.promise;
      } finally {
        clearTimeout(deadline);
      }
      f.admit("retry", "message", "discussion", 2);
      expect(received).toEqual(["task:retry"]);
      expect(
        f.db
          .prepare(
            "SELECT count(*) AS n FROM events WHERE event_type = 'app.task.requested' AND idempotency_key = 'task:retry'",
          )
          .get(),
      ).toEqual({ n: 1 });
      return {
        state: "converged",
        summary: "Recovered the accepted input",
        facts: [],
        inputKeys: ["task:ask", "task:retry"],
      };
    } finally {
      f.bus.setPersistenceSubscriber(writer.handler);
      stop();
    }
  });
  try {
    f.admit("ask");
    await f.run();
    expect(f.store.readTask("work")?.status.summary).toBe("Recovered the accepted input");
    expect(received).toEqual(["task:retry"]);
    expect(f.store.readTask("work")?.status.executionFailures ?? 0).toBe(0);
    await f.inbox.host.refreshTaskResults("sample", "work");
    expect(f.inbox.host.get("retry")?.status).toBe("done");
  } finally {
    setSystemTime();
    await f.close();
  }
});

test.each(["dedicated", "legacy receipt", "legacy message"] as const)(
  "%s communication receipts preserve exact operations and reply lookup after restart",
  async (storage) => {
    const accept: TaskCommunication = {
      id: "accept",
      inputId: "ask",
      topic: { kind: "new", title: "Accepted work" },
      requestUpdates: [{ id: "work-request", expectedRevision: 0, disposition: "open", scope: "Original scope" }],
    };
    const explain = { ...progress, id: "explain" };
    let original: TaskChangeReceipt["communication"];
    let calls = 0;
    const f = await fixture(async (attempt) => {
      calls++;
      if (calls === 1) {
        original = (await attempt.apply({ communication: [accept, explain] })).communication;
        await attempt.apply({
          communication: [
            {
              id: "revise",
              inputId: "ask",
              requestUpdates: [
                { id: "work-request", expectedRevision: 1, disposition: "open", scope: "Revised scope" },
              ],
            },
          ],
        });
        throw new Error("Interrupted after revising the Request");
      }
      // Different batches force per-operation reads, independent of the batch receipt.
      expect((await attempt.apply({ communication: [explain] })).communication).toEqual([original![1]!]);
      expect((await attempt.apply({ communication: [accept] })).communication).toEqual([original![0]!]);
      expect(readConversationRequest(f.db, "sample", "discussion", "work-request")).toMatchObject({
        revision: 2,
        scope: "Revised scope",
      });
      await expect(attempt.apply({ communication: [{ ...explain, message: "Changed explanation" }] })).rejects.toThrow(
        "different content",
      );
      await expect(attempt.apply({ communication: [{ ...accept, topic: { kind: "none" } }] })).rejects.toThrow(
        "different content",
      );
      await expect(attempt.apply({ communication: [{ ...accept, id: `${accept.id} ` }] })).rejects.toThrow(
        "different content",
      );
      const cited = (
        await attempt.apply({
          communication: [
            {
              id: "cite",
              inputId: "ask",
              replyId: explain.id,
              requestUpdates: [
                { id: "work-request", expectedRevision: 2, disposition: "fulfilled", reason: "Work verified" },
              ],
            },
          ],
        })
      ).communication![0]!;
      expect(cited.messageId).toBe(original![1]!.messageId);
      expect(cited.requests?.[0]).toMatchObject({ revision: 3, closure: { messageId: cited.messageId } });
      await expect(
        attempt.apply({
          communication: [
            {
              id: "cite-alias",
              inputId: "ask",
              replyId: "cite",
              topic: { kind: "none" },
            },
          ],
        }),
      ).rejects.toThrow("replyId must name a published explanation");
      return {
        state: "waiting",
        summary: "Waiting for review",
        facts: [],
        conditions: [
          { id: "review", type: "review.completed", subject: "review:work", expected: true, owner: "app:sample" },
        ],
      };
    });
    try {
      const published: string[] = [];
      f.bus.subscribe((event) => published.push(event.type));
      f.admit("ask");
      await f.run();
      expect(f.store.readTask("work")?.status.summary).toContain("Interrupted after revising");
      expect(published).not.toContain("app.task.communication.updated");
      expect(
        f.db.prepare("SELECT count(*) AS n FROM events WHERE event_type = 'app.task.communication.updated'").get(),
      ).toEqual({ n: 0 });
      if (storage !== "dedicated") {
        // Retained pre-slice formats: a separate receipt fact, or a full message fact.
        const row = f.db.prepare("SELECT data FROM events WHERE event_type = 'conversation.message.created'").get() as {
          data: string;
        };
        const data = { ...JSON.parse(row.data), communication: explain, receipt: original![1]! };
        if (storage === "legacy receipt") {
          f.db.run(
            `INSERT INTO events
            (event_type, source, owner, data, project_id, task_id, ingress_source, idempotency_scope, idempotency_key, timestamp)
            VALUES ('app.task.communication.updated', 'app-task:sample', 'agent:owner', ?, 'sample', 'work',
              'app-task:sample', 'sample', ?, ?)`,
            [JSON.stringify(data), data.idempotencyKey, Date.now()],
          );
        } else {
          const legacyKey = `task:sample:work:${data.emission.generation}:emit:communication:explain`;
          data.idempotencyKey = legacyKey;
          f.db.run(
            `UPDATE events SET data = ?, idempotency_key = ?, body_ref = NULL, body_sha256 = NULL, body_bytes = NULL
            WHERE event_type = 'conversation.message.created'`,
            [JSON.stringify(data), legacyKey],
          );
        }
        f.db.run("DELETE FROM app_task_communication_receipts WHERE communication_id = 'explain'");
      }
      const legacyRows = storage === "legacy receipt" ? 1 : 0;
      await f.reopen();
      f.bus.subscribe((event) => published.push(event.type));
      makeTaskRetryDue(f.store, "work");
      await f.run();
      expect(calls).toBe(2);
      expect(f.store.readTask("work")?.status.phase).toBe("waiting");
      expect(
        f.db.prepare("SELECT count(*) AS n FROM events WHERE event_type = 'app.task.communication.updated'").get(),
      ).toEqual({ n: legacyRows });
      expect(published).not.toContain("app.task.communication.updated");
      expect(
        listAppConversationMessages(f.db, "sample", "discussion").filter(({ author }) => author.kind === "agent"),
      ).toHaveLength(1);
    } finally {
      await f.close();
    }
  },
);

test("communication receipts, Requests, Topics and publications roll back together before a corrected retry", async () => {
  const change: TaskCommunication = {
    id: "atomic",
    inputId: "ask",
    message: "Accepted scope",
    topic: { kind: "new", title: "Atomic Topic" },
    requestUpdates: [{ id: "atomic-request", expectedRevision: 0, disposition: "open", scope: "Atomic scope" }],
  };
  const f = await fixture(async (attempt) => {
    await expect(
      attempt.apply({
        communication: [
          change,
          {
            id: "invalid-reply",
            inputId: "ask",
            replyId: "missing",
            topic: { kind: "none" },
          },
        ],
      }),
    ).rejects.toThrow("replyId must name");
    expect(f.db.prepare("SELECT count(*) AS n FROM app_task_communication_receipts").get()).toEqual({ n: 0 });
    expect(readConversationRequest(f.db, "sample", "discussion", "atomic-request")).toBeNull();
    expect(f.db.prepare("SELECT count(*) AS n FROM conversation_topics WHERE title = 'Atomic Topic'").get()).toEqual({
      n: 0,
    });
    expect(
      f.db.prepare("SELECT count(*) AS n FROM events WHERE event_type = 'conversation.message.created'").get(),
    ).toEqual({ n: 0 });
    const receipt = await attempt.apply({ communication: [change] });
    expect(receipt.communication?.[0]).toMatchObject({ id: "atomic", requests: [{ revision: 1 }] });
    return {
      state: "waiting",
      summary: "Waiting for review",
      facts: [],
      conditions: [
        { id: "review", type: "review.completed", subject: "review:work", expected: true, owner: "app:sample" },
      ],
    };
  });
  try {
    const messages: AgentEvent[] = [];
    f.bus.subscribe((event) => {
      if (event.type === "conversation.message.created") messages.push(event);
    });
    f.admit("ask");
    await f.run();
    expect(f.store.readTask("work")?.status.phase).toBe("waiting");
    expect(messages).toHaveLength(1);
    await f.reopen();
    expect(f.db.prepare("SELECT count(*) AS n FROM app_task_communication_receipts").get()).toEqual({ n: 1 });
    expect(readConversationRequest(f.db, "sample", "discussion", "atomic-request")?.revision).toBe(1);
  } finally {
    await f.close();
  }
});

test("communication ids and reply lookup remain scoped to the exact Task generation", async () => {
  const receipts: string[] = [];
  const f = await fixture(async (attempt) => {
    const inputId = attempt.task.id === "reviewer" ? "review-ask" : "ask";
    if (receipts.length) {
      await expect(
        attempt.apply({
          communication: [
            {
              id: "foreign-reply",
              inputId,
              replyId: "same-id",
              topic: { kind: "none" },
            },
          ],
        }),
      ).rejects.toThrow("replyId must name a published explanation");
    }
    const receipt = await attempt.apply({ communication: [{ id: "same-id", inputId, message: "Scoped explanation" }] });
    receipts.push(receipt.communication![0]!.messageId!);
    return {
      state: "waiting",
      summary: "Waiting for review",
      facts: [],
      conditions: [
        {
          id: `review-${attempt.task.id}`,
          type: "review.completed",
          subject: `review:${attempt.task.id}`,
          expected: true,
          owner: "app:sample",
        },
      ],
    };
  });
  try {
    f.admit("ask");
    await f.run();
    expect(receipts).toHaveLength(1);
    f.admit("review-ask", "review", "discussion", 2);
    await f.run("reviewer");
    expect(receipts).toHaveLength(2);
    const task = f.store.readTask("work")!;
    const { owner, ...spec } = task.spec;
    observeAppTaskIntent(
      appTaskContext({ appDir: "fixture", projectDir: "fixture", agent: "owner", resourceStore: f.store }),
      { appAgent: "owner", intent: { ...spec, agent: owner, id: "work", outcome: "Handle the revised ask" } },
    );
    expect(f.store.readTask("work")?.metadata.generation).toBe(task.metadata.generation + 1);
    await f.reopen();
    await f.run();
    expect(receipts).toHaveLength(3);
    expect(new Set(receipts).size).toBe(3);
    expect(f.db.prepare("SELECT count(*) AS n FROM app_task_communication_receipts").get()).toEqual({ n: 3 });
  } finally {
    await f.close();
  }
});

test("App ending policy atomically closes a finite task, returns its caller answer and stays closed across restart", async () => {
  let calls = 0;
  const f = await fixture(async (attempt) => {
    calls++;
    expect((await attempt.read.contract("sample")).taskPolicy).toEqual({ closeOnResult: true });
    return { state: "converged", summary: "Scoped assessment completed", response: "No change is justified", facts: ["Evidence verified"], result: { endAssignment: true } };
  }, undefined, undefined, undefined, {
    closeOnResult: ({ acceptedResult }) => acceptedResult.result?.endAssignment === true
      ? { reason: "Finite request answered with verified evidence" } : null,
  });
  try {
    f.admit("ask");
    await f.run();
    await f.inbox.host.refreshTaskResults("sample", "work");
    const task = f.store.readTask("work")!;
    const accepted = f.store.readAttempt(task.status.observedAttemptId!)?.acceptedResult;
    expect(f.store.readCancellation("work")).toMatchObject({ kind: "closed", acceptedResultAttemptId: task.status.observedAttemptId, decidedBy: { kind: "app-policy" } });
    expect(accepted).toMatchObject({ response: "No change is justified", inputKeys: [expect.any(String)] });
    const item = getAppInboxItem(f.db, "ask");
    expect(item?.status).toBe("done");
    expect(listAppConversationMessages(f.db, "sample", "discussion").some((message) => message.text === "No change is justified")).toBe(true);
    expect(f.db.prepare("SELECT count(*) AS n FROM events WHERE event_type='app.task.cancelled'").get()).toEqual({ n: 1 });
    await f.reopen();
    await f.run();
    expect(calls).toBe(1);
    expect(f.store.readAttempt(task.status.observedAttemptId!)?.acceptedResult).toEqual(accepted);
    expect(f.store.readCancellation("work")?.kind).toBe("closed");
    expect(f.db.prepare("SELECT count(*) AS n FROM events WHERE event_type='app.task.cancelled'").get()).toEqual({ n: 1 });
  } finally { await f.close(); }
});

test("a failed App ending decision rolls back the answer publication and accepted result together", async () => {
  const f = await fixture(async () => ({
    state: "converged", summary: "Scoped assessment completed", response: "No change is justified",
    facts: ["Evidence verified"], result: { endAssignment: true },
  }), undefined, undefined, undefined, { closeOnResult: () => ({ reason: " " }) });
  try {
    f.admit("ask");
    await f.run();
    const task = f.store.readTask("work")!;
    expect(f.store.readCancellation("work")).toBeNull();
    expect(task.status.summary).toContain("nonblank closure reason");
    const attempts = Object.values(f.store.readTaskContext({ taskIds: ["work"] }).attempts ?? {});
    expect(attempts.every(attempt => !attempt.acceptedResult)).toBe(true);
    expect(listAppConversationMessages(f.db, "sample", "discussion").some(message => message.text === "No change is justified")).toBe(false);
    expect(getAppInboxItem(f.db, "ask")?.status).not.toBe("done");
    await f.reopen();
    expect(f.store.readCancellation("work")).toBeNull();
  } finally { await f.close(); }
});

test("ordinary Task publishes before failure, reuses the publication after restart, and retains the ask", async () => {
  let calls = 0;
  const f = await fixture(async (attempt) => {
    calls++;
    expect(attempt.events.inputs?.[0]).toMatchObject({
      id: "ask",
      key: "task:ask",
      communication: { conversationId: "discussion", replyTo: "ask" },
    });
    expect(attempt.events.inputs?.[0]).not.toHaveProperty("input");
    expect(JSON.stringify(attempt.events.communication)).not.toContain("synthetic-chat");
    if (calls === 1) {
      await attempt.apply({
        communication: [
          {
            id: "accept-ask",
            inputId: "ask",
            requestUpdates: [
              { id: "requested-work", expectedRevision: 0, scope: "Test and review the change", disposition: "open" },
            ],
          },
        ],
      });
      const published = await attempt.apply({ communication: [progress] });
      expect(published.communication?.[0]?.messageId).toMatch(/^task-message:/);
      throw new Error("Execution failed after publication");
    }
    expect(attempt.events.communication?.[0]?.requests?.[0]).toMatchObject({
      id: "requested-work",
      status: "open",
      revision: 1,
    });
    // Retained publications remain visible on retry even though the original
    // input body is already supplied by Task events. The operation can be cited.
    expect(attempt.events.communication?.[0]?.messages).toMatchObject([
      { text: progress.message, metadata: { communicationId: "progress" } },
    ]);
    const replay = await attempt.apply({ communication: [progress] });
    expect(replay.communication?.[0]?.messageId).toMatch(/^task-message:/);
    await expect(attempt.apply({ communication: [{ ...progress, message: "Different text" }] })).rejects.toThrow(
      "different content",
    );
    return {
      state: "waiting",
      summary: "Tests complete, waiting for review",
      facts: ["tests:passed"],
      communication: [
        {
          id: "explain-wait",
          inputId: "ask",
          replyId: "progress",
          requestUpdates: [
            { id: "requested-work", expectedRevision: 1, disposition: "open", reason: "Review is pending" },
          ],
        },
      ],
      conditions: [
        {
          id: "review",
          type: "review.completed",
          subject: "review:change",
          expected: { approved: true },
          owner: "agent:reviewer",
        },
      ],
    };
  });
  try {
    f.admit("ask");
    await f.run();
    expect(f.store.readTask("work")?.status.executionFailures).toBe(1);
    expect(readConversationRequest(f.db, "sample", "discussion", "requested-work")?.status).toBe("open");
    expect(
      listAppConversationMessages(f.db, "sample", "discussion")
        .filter(({ author }) => author.kind === "agent")
        .map(({ text }) => text),
    ).toEqual([progress.message!]);
    await f.reopen();
    // A due retry after reopening reuses the already committed publication.
    makeTaskRetryDue(f.store, "work");
    await f.run();
    expect(calls).toBe(2);
    expect(f.store.readTask("work")?.status.phase).toBe("waiting");
    expect(readConversationRequest(f.db, "sample", "discussion", "requested-work")?.status).toBe("open");
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM app_task_admissions WHERE app_id = 'sample'").get()?.n).toBe(1);
    expect(
      f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'conversation.message.created'").get()?.n,
    ).toBe(1);
    expect(
      listAppConversationMessages(f.db, "sample", "discussion").filter(({ author }) => author.kind === "agent"),
    ).toHaveLength(1);
    expect(listAppInboxItems(f.db, { appId: "sample" })[0]?.status).not.toBe("done");
  } finally {
    await f.close();
  }
});

test("a lost reply acknowledgment survives restart without consuming a sibling's timed obligation", async () => {
  const due = Date.now() + 3_600_000;
  const answer: TaskCommunication = {
    id: "verified-repair", inputId: "repair", message: "Restart replay delivered one reply.",
    requestUpdates: [{ id: "repair-request", expectedRevision: 0, scope: "Verify reply delivery", disposition: "open" }],
  };
  let interrupt = true;
  let replayId: string | undefined;
  const f = await fixture(async (attempt) => {
    if (attempt.events.inputs?.some(input => input.id === "repair")) {
      const receipt = await attempt.apply({ communication: [answer] });
      if (interrupt) {
        interrupt = false;
        throw new Error("Interrupted after publication, before consuming the receipt");
      }
      replayId = receipt.communication?.[0]?.messageId;
      return {
        state: "converged", inputKeys: ["task:repair"], summary: "Repair verified", facts: ["replay:one"],
        communication: [{ id: "settle-repair", inputId: "repair", replyId: answer.id, requestUpdates: [
          { id: "repair-request", expectedRevision: 1, disposition: "fulfilled", reason: "Reply verified" },
        ] }],
      };
    }
    if (Date.now() < due) {
      return {
        state: "waiting", inputKeys: ["task:training"], summary: "Awaiting training evidence", facts: [], reviewAt: due,
        communication: [{ id: "accept-training", inputId: "training", requestUpdates: [
          { id: "training-request", expectedRevision: 0, scope: "Evaluate training", disposition: "open" },
        ] }],
      };
    }
    return {
      state: "converged", inputKeys: ["task:training"], summary: "Training verified", facts: ["training:verified"],
      communication: [{ id: "finish-training", inputId: "training", message: "Training verified.", requestUpdates: [
        { id: "training-request", expectedRevision: 1, disposition: "fulfilled", reason: "Training verified" },
      ] }],
    };
  });
  const replies = () => listAppConversationMessages(f.db, "sample", "discussion")
    .filter(m => m.author.kind === "agent").map(({ replyTo, text }) => ({ replyTo, text }));
  const repairReply = { replyTo: "repair", text: answer.message };
  try {
    f.admit("training");
    await f.run();
    f.admit("repair", "message", "discussion", 2);
    await f.run();
    expect(f.store.readTask("work")?.status.executionFailures).toBe(1);
    expect(replies()).toEqual([repairReply]);
    expect(f.inbox.host.get("repair")?.status).toBe("handling");
    expect(readConversationRequest(f.db, "sample", "discussion", "repair-request")?.status).toBe("open");
    const published = listAppConversationMessages(f.db, "sample", "discussion").find(m => m.replyTo === "repair")!;
    const retryAt = f.store.readTask("work")!.status.executionRetryAt!;
    expect(retryAt).toBeLessThan(due);

    await f.reopen();
    setSystemTime(retryAt + 1);
    await f.run();
    await f.inbox.host.refreshTaskResults("sample", "work");
    expect(replayId).toMatch(/^task-message:/);
    expect(replayId).toBe(published.id);
    expect(f.inbox.host.get("repair")?.status).toBe("done");
    expect(readConversationRequest(f.db, "sample", "discussion", "repair-request")?.status).toBe("closed");
    expect(f.inbox.host.get("training")?.status).toBe("handling");
    expect(readConversationRequest(f.db, "sample", "discussion", "training-request")?.status).toBe("open");
    expect(f.store.readTask("work")?.status.inputWaits?.["task:training"]?.reviewAt).toBe(due);
    expect(replies()).toEqual([repairReply]);

    await f.reopen();
    setSystemTime(due + 1);
    await f.run();
    await f.inbox.host.refreshTaskResults("sample", "work");
    expect(f.inbox.host.get("training")?.status).toBe("done");
    expect(readConversationRequest(f.db, "sample", "discussion", "training-request")?.status).toBe("closed");
    expect(replies()).toEqual([repairReply, { replyTo: "training", text: "Training verified." }]);
  } finally {
    setSystemTime();
    await f.close();
  }
});

async function until(check: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Expected Task transition");
    await Bun.sleep(5);
  }
}

test("a timed input without a reply route survives independent work and a retried handoff", async () => {
  const due = Date.now() + 3_600_000;
  const handoff = {
    requests: [{ id: "offline", appId: "sample", input: { kind: "review", data: { outcome: "Verify offline" } } }],
    conditions: [{ requestId: "offline" }],
  };
  let attempts = 0;
  let reviews = 0;
  let receivedResult = false;
  const release = Promise.withResolvers<void>();
  const f = await fixture(async (attempt) => {
    if (attempt.task.id === "reviewer") {
      reviews++;
      await release.promise;
      return { state: "converged", summary: "Verified offline", facts: ["verified"] };
    }
    attempts++;
    if (attempts === 1) {
      expect(attempt.events.inputs?.find(i => i.id === "notice")?.communication).toBeUndefined();
      await attempt.apply(handoff);
      throw new Error("Interrupted after the handoff");
    }
    receivedResult = attempt.events.items.some(
      ({ event }) => event.type === "app.dependency.updated" && event.data.status === "done",
    );
    return {
      state: "waiting",
      inputKeys: ["task:notice"],
      reviewAt: due,
      summary: "Human decision still pending",
      facts: ["route:unavailable"],
      ...(attempts === 2 ? handoff : {}),
    };
  });
  const deliveries = () => listAppInboxItems(f.db, { appId: "sample" }).filter(i => i.id !== "notice");
  try {
    f.inbox.host.admit({
      id: "notice",
      appId: "sample",
      source: { kind: "app", id: "monitor" },
      input: { kind: "evidence", data: { outcome: "Review the publication blocker" } },
    });
    await f.run();
    const retryAt = f.store.readTask("work")!.status.executionRetryAt!;
    await until(() => Boolean(f.store.readTask("reviewer")));
    const original = deliveries().map(i => i.id);
    expect(original).toHaveLength(1);
    setSystemTime(retryAt + 1);
    await f.run();
    expect(deliveries().map(i => i.id)).toEqual(original);
    expect(f.store.readTask("work")?.status.inputWaits?.["task:notice"]?.reviewAt).toBe(due);
    const review = f.run("reviewer");
    release.resolve();
    await review;
    await until(() => f.store.readTask("reviewer")?.status.observedGeneration === 1);
    await f.inbox.host.refreshTaskResults("sample", "reviewer");
    await f.run();
    expect(reviews).toBe(1);
    expect(attempts).toBe(3);
    expect(receivedResult).toBe(true);
    await f.reopen();
    expect(f.inbox.host.get("notice")?.status).toBe("handling");
    expect(f.store.readTask("work")?.status.inputWaits?.["task:notice"]?.reviewAt).toBe(due);
    expect(deliveries().map(i => i.id)).toEqual(original);
    expect(listAppConversationMessages(f.db, "sample", "discussion")).toHaveLength(0);
  } finally {
    release.resolve();
    setSystemTime();
    await f.close();
  }
});

test("one ordinary Task asks for review, continues testing, and answers through its original context", async () => {
  let parentCalls = 0;
  let reviewed = false;
  let testsPassed = false;
  let releaseReview!: () => void;
  const reviewPermission = new Promise<void>((resolve) => {
    releaseReview = resolve;
  });
  const f = await fixture(async (attempt) => {
    if (attempt.task.id === "reviewer") {
      expect(attempt.events.inputs?.[0]?.communication).toBeUndefined();
      await expect(attempt.read.communication!("ask")).rejects.toThrow("accepted by this Task");
      await expect(
        attempt.apply({ communication: [{ id: "steal-reply", inputId: "ask", message: "I own the ask now" }] }),
      ).rejects.toThrow("accepted by this Task");
      await reviewPermission;
      reviewed = true;
      return { state: "converged", summary: "Review approved", facts: ["review:approved"], result: { approved: true } };
    }
    parentCalls++;
    if (parentCalls === 1) {
      await attempt.apply({
        communication: [
          {
            id: "accept",
            inputId: "ask",
            requestUpdates: [
              { id: "change", expectedRevision: 0, scope: "Review and test the change", disposition: "open" },
            ],
          },
        ],
      });
      const receipt = await attempt.apply({
        requests: [
          { id: "review", appId: "sample", input: { kind: "review", data: { outcome: "Review the change" } } },
        ],
        conditions: [{ requestId: "review" }],
      });
      expect(receipt.requests).toHaveLength(1);
      return {
        state: "waiting",
        continue: true,
        summary: "Review requested; test next",
        facts: ["review:requested"],
        communication: [{ id: "started", inputId: "ask", message: "Review requested; I am running the tests." }],
      };
    }
    if (!reviewed) {
      testsPassed = true;
      return { state: "waiting", summary: "Tests passed; review is pending", facts: ["tests:passed"] };
    }
    expect(testsPassed).toBe(true);
    expect(attempt.events.continuedInputs?.length).toBeGreaterThan(0);
    return {
      state: "converged",
      summary: "Tested and reviewed",
      facts: ["tests:passed", "review:approved"],
      communication: [
        {
          id: "answer",
          inputId: "ask",
          message: "The change passed tests and review.",
          requestUpdates: [
            { id: "change", expectedRevision: 1, disposition: "fulfilled", reason: "Tests and review are complete" },
          ],
        },
      ],
    };
  });
  try {
    f.admit("ask");
    await f.run();
    await f.run();
    expect(testsPassed).toBe(true);
    expect(f.store.readTask("work")?.status.phase).toBe("waiting");
    expect(parentCalls).toBe(2);
    expect(readConversationRequest(f.db, "sample", "discussion", "change")?.status).toBe("open");
    await until(() => Boolean(f.store.readTask("reviewer")));
    await f.run();
    expect(parentCalls).toBe(2); // An open Request alone cannot schedule execution.
    const reviewRun = f.run("reviewer");
    releaseReview();
    await reviewRun;
    await f.inbox.host.refreshTaskResults("sample", "reviewer");
    await f.run();
    await until(() => readConversationRequest(f.db, "sample", "discussion", "change")?.status === "closed");
    await f.inbox.host.refreshTaskResults("sample", "work");
    const messages = listAppConversationMessages(f.db, "sample", "discussion").filter(
      ({ author }) => author.kind === "agent",
    );
    expect(messages.map(({ text }) => text).sort()).toEqual(
      ["Review requested; I am running the tests.", "The change passed tests and review."].sort(),
    );
    expect(messages.every(({ metadata }) => metadata?.channelTargetId === "synthetic-chat")).toBe(true);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM conversation_requests").get()?.n).toBe(1);
    expect(listAppInboxItems(f.db, { appId: "sample" }).find(({ id }) => id === "ask")?.status).toBe("done");
    expect(f.store.readTrigger("work")).toBeNull();
    expect(parentCalls).toBe(3);
  } finally {
    releaseReview();
    await f.close();
  }
});

test("common Conversation execution retains old admissions and can read ordinary addressed input in the same Task", async () => {
  let calls = 0;
  const f = await fixture(async (attempt) => {
    calls++;
    const inputs = attempt.events.inputs!;
    expect(inputs.map(({ id }) => id).sort()).toEqual(["ask", "evidence"]);
    expect(inputs.find(({ id }) => id === "ask")?.communication?.replyTo).toBe("ask");
    expect(inputs.find(({ id }) => id === "evidence")?.communication).toBeUndefined();
    expect(attempt.events.communication).toHaveLength(1);
    if (calls === 1)
      return {
        state: "waiting",
        continue: true,
        summary: "Keep testing here",
        facts: ["test:started"],
        communication: [
          {
            id: "progress",
            inputId: "ask",
            message: "Testing the updated requirement.",
            requestUpdates: [
              { id: "work", expectedRevision: 0, scope: "Test the updated requirement", disposition: "open" },
            ],
          },
        ],
      };
    return {
      state: "converged",
      summary: "Test complete",
      facts: ["test:passed"],
      communication: [
        {
          id: "answer",
          inputId: "ask",
          message: "The updated requirement passed.",
          requestUpdates: [
            { id: "work", expectedRevision: 1, disposition: "fulfilled", reason: "Verified the complete requirement" },
          ],
        },
      ],
    };
  }, "task");
  try {
    const admitted = f.admit("ask").item;
    const taskId = admitted.executionTaskId!;
    const generation = f.store.readTask(taskId)!.metadata.generation;
    const oldKey = admitted.taskAdmissionKey;
    await f.useTaskMode();
    const extra = f.inbox.host.admit({
      appId: "sample",
      id: "evidence",
      source: { kind: "app", id: "reviewer" },
      targetTaskId: taskId,
      input: { kind: "evidence", data: { finding: "Use the updated requirement" } },
    });
    expect(extra.item.taskAdmissionKey).toBe("task:evidence");
    await f.run(taskId);
    expect(f.store.readTask(taskId)?.status.phase).toBe("pending");
    await f.run(taskId);
    await f.inbox.host.refreshTaskResults("sample", taskId);
    const rows = listAppInboxItems(f.db, { appId: "sample" });
    expect(rows.find(({ id }) => id === "ask")).toMatchObject({
      status: "done",
      executionTaskId: taskId,
      taskAdmissionKey: oldKey,
    });
    expect(rows.find(({ id }) => id === "evidence")?.status).toBe("done");
    expect(f.store.readTask(taskId)?.metadata.generation).toBe(generation);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM app_task_admissions WHERE app_id = 'sample'").get()?.n).toBe(2);
    expect(
      listAppConversationMessages(f.db, "sample", "discussion").filter(({ author }) => author.kind === "agent"),
    ).toHaveLength(2);
    expect(f.store.readTrigger(taskId)).toBeNull();
    expect(calls).toBe(2);
  } finally {
    await f.close();
  }
});

test("mixed-batch Stop emits interruption, rejects the late answer and completes ordinary input on a fresh attempt", async () => {
  let stopped = false;
  let stopEvents = 0;
  let stopError: unknown;
  const inputBatches: string[][] = [];
  const stopObserved = Promise.withResolvers<void>();
  const f = await fixture(async () => ({ state: "converged", summary: "Evidence handled", facts: [] }), "task",
    async ({ attempt }) => {
      inputBatches.push(attempt.events.inputs?.map(({ id }) => id).sort() ?? []);
      if (stopped) return;
      stopped = true;
      try {
        stopLoadedConversationTurn({ bus: f.bus, target: {
          appId: "sample", conversationId: "discussion", turnId: attempt.attemptId,
          expectedRevision: f.store.readTask(attempt.task.id)!.metadata.generation,
        } });
        await stopObserved.promise;
      } catch (error) { stopError = error; throw error; }
    });
  const unsubscribe = f.bus.listen((event) => {
    if (event.type === "app.task.attempt.stopped") { stopEvents++; stopObserved.resolve(); }
  });
  try {
    const ask = f.admit("ask").item;
    const evidence = f.inbox.host.admit({
      id: "evidence", appId: "sample", targetTaskId: ask.executionTaskId!,
      source: { kind: "app", id: "reviewer" }, input: { kind: "evidence", data: { finding: "Verified" } },
    }).item;
    await f.run(ask.executionTaskId!);
    expect(stopError).toBeUndefined();
    expect(stopped).toBe(true);
    expect(stopEvents).toBe(1);
    expect(getAppInboxItem(f.db, "ask")?.handling?.phase).toBe("stopped");
    await until(() => Object.values(f.store.readTaskContext({ taskIds: [ask.executionTaskId!] }).attempts ?? {})
      .some(({ acceptedResult }) => acceptedResult?.state === "converged"));
    const attempts = Object.values(f.store.readTaskContext({ taskIds: [ask.executionTaskId!] }).attempts ?? {});
    expect(attempts).toHaveLength(2);
    const interrupted = attempts.find(({ failureReason }) => failureReason === "owner-stopped");
    expect(interrupted?.state).toBe("interrupted");
    expect(interrupted?.acceptedResult).toBeUndefined();
    await f.inbox.host.refreshTaskResults("sample", ask.executionTaskId!);
    expect(inputBatches).toEqual([["ask", "evidence"], ["evidence"]]);
    expect(getAppInboxItem(f.db, "evidence")).toMatchObject({
      status: "done", taskAdmissionKey: "task:evidence", source: evidence.source,
      targetTaskId: evidence.targetTaskId, result: { summary: "Evidence handled" },
    });
    expect(getAppInboxItem(f.db, "ask")?.handling?.phase).toBe("stopped");
  } finally { unsubscribe(); await f.close(); }
});

test("Request revisions and ownership are checked before publication, independently of waiting", async () => {
  const f = await fixture(async (attempt) => {
    if (attempt.task.id === "reviewer") {
      await expect(
        attempt.apply({
          communication: [
            {
              id: "take-over",
              inputId: "review-input",
              message: "Closed by reviewer",
              requestUpdates: [{ id: "ask-scope", expectedRevision: 3, disposition: "fulfilled", reason: "reviewed" }],
            },
          ],
        }),
      ).rejects.toThrow("accepted by this Task");
      return { state: "converged", summary: "Contribution only", facts: [] };
    }
    const accept = await attempt.apply({
      communication: [
        {
          id: "accept",
          inputId: "ask",
          requestUpdates: [{ id: "ask-scope", expectedRevision: 0, scope: "Test A", disposition: "open" }],
        },
      ],
    });
    expect(accept.communication?.[0]?.requests?.[0]?.revision).toBe(1);
    await attempt.apply({
      communication: [
        {
          id: "refine",
          inputId: "ask",
          requestUpdates: [{ id: "ask-scope", expectedRevision: 1, scope: "Test A and B", disposition: "open" }],
        },
      ],
    });
    expect(await attempt.read.communication!("ask", { action: "request", id: "ask-scope" })).toMatchObject({
      revision: 2,
      scope: "Test A and B",
    });
    await expect(
      attempt.apply({
        communication: [
          {
            id: "stale-answer",
            inputId: "ask",
            message: "Only A passed",
            requestUpdates: [
              { id: "ask-scope", expectedRevision: 1, disposition: "fulfilled", reason: "Test A passed" },
            ],
          },
        ],
      }),
    ).rejects.toThrow("revision changed");
    await expect(
      attempt.publish("unscoped", { type: "conversation.message.created", data: { text: "Bypass context" } }),
    ).rejects.toThrow("Use Task communication");
    return {
      state: "waiting",
      summary: "Original ask fulfilled; independent review still pending",
      facts: ["tests:A-and-B:passed"],
      communication: [
        {
          id: "answer",
          inputId: "ask",
          message: "A and B passed.",
          requestUpdates: [
            { id: "ask-scope", expectedRevision: 2, disposition: "fulfilled", reason: "Verified both requirements" },
          ],
        },
      ],
      conditions: [
        {
          id: "extra-review",
          type: "review.completed",
          subject: "review:extra",
          owner: "agent:reviewer",
          expected: true,
        },
      ],
    };
  });
  try {
    f.admit("ask");
    await f.run();
    expect(f.store.readTask("work")?.status.phase).toBe("waiting");
    expect(readConversationRequest(f.db, "sample", "discussion", "ask-scope")).toMatchObject({
      revision: 3,
      status: "closed",
      scope: "Test A and B",
    });
    f.inbox.host.admit({
      appId: "sample",
      id: "review-input",
      conversationId: "discussion",
      source: { kind: "app", id: "reviewer" },
      input: { kind: "review", data: {} },
    });
    await f.run("reviewer");
    const messages = listAppConversationMessages(f.db, "sample", "discussion").filter(
      ({ author }) => author.kind === "agent",
    );
    expect(messages.map(({ text }) => text)).toEqual(["A and B passed."]);
    expect(
      f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'conversation.message.created'").get()?.n,
    ).toBe(1);
  } finally {
    await f.close();
  }
});

test("a final response uses the common saved context without a duplicate result projection", async () => {
  const f = await fixture(
    async () => ({ state: "converged", summary: "Answered", response: "Here is the answer.", facts: [] }),
    "task",
  );
  try {
    const item = f.admit("ask").item;
    await f.run(item.executionTaskId!);
    expect(
      listAppConversationMessages(f.db, "sample", "discussion")
        .filter(({ author }) => author.kind === "agent")
        .map(({ text }) => text),
    ).toEqual(["Here is the answer."]);
    expect(listAppInboxItems(f.db, { appId: "sample" })[0]?.status).toBe("done");
  } finally {
    await f.close();
  }
});

test("managed finish preflight checks a combined decision without keeping state or publishing", async () => {
  const proposal = {
    state: "converged" as const,
    summary: "Answered",
    facts: [],
    communication: [
      {
        id: "accept",
        inputId: "ask",
        requestUpdates: [
          { id: "scope", expectedRevision: 0, scope: "Answer the question", disposition: "open" as const },
        ],
      },
      {
        id: "answer",
        inputId: "ask",
        message: "Here is the answer.",
        topic: { kind: "new" as const, title: "Question" },
        requestUpdates: [
          { id: "scope", expectedRevision: 1, disposition: "fulfilled" as const, reason: "Answered completely" },
        ],
      },
    ],
  };
  const f = await fixture(
    async () => proposal,
    "task",
    async ({ validateResult }) => {
      expect(validateResult!(proposal)).toBeNull();
      expect(readConversationRequest(f.db, "sample", "discussion", "scope")).toBeNull();
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM conversation_topics").get()?.n).toBe(0);
      expect(
        f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'conversation.message.created'").get()?.n,
      ).toBe(0);
      expect(validateResult!({ ...proposal, communication: [proposal.communication[1]!] })).toContain(
        "requires a scope",
      );
      expect(validateResult!(proposal)).toBeNull();
    },
  );
  try {
    const input = f.admit("ask").item;
    await f.run(input.executionTaskId!);
    expect(readConversationRequest(f.db, "sample", "discussion", "scope")?.status).toBe("closed");
    expect(
      listAppConversationMessages(f.db, "sample", "discussion").filter(({ author }) => author.kind === "agent"),
    ).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("managed finish corrects invalid input scope in one model execution and preserves independent work", async () => {
  const managerRoot = mkdtempSync(join(tmpdir(), "task-managed-finish-"));
  let originalKey = "";
  let liveKey = "";
  let laterKey = "";
  let wrongTaskKey = "";
  let addLaterInput = () => {};
  let modelRequests = 0;
  let usefulFeedback = "";
  const proposal = {
    state: "waiting" as const,
    summary: "Recorded the reviewed work; independent review remains",
    facts: ["review:complete"],
    report: true as const,
    result: { artifact: "candidate" },
    inputKeys: [] as string[],
    conditions: [
      {
        id: "independent-review",
        type: "review.completed",
        subject: "change:candidate",
        expected: true,
        owner: "app:sample",
      },
    ],
  };
  const finishCall = (id: string, result: typeof proposal): ToolCall => ({
    type: "toolCall",
    id,
    name: "finish",
    arguments: {
      status: "done",
      summary: result.summary,
      facts: ["Synthetic managed execution completed"],
      output: result,
    },
  });
  const manager = new SubagentManager({
    persistDir: managerRoot,
    agentRunFactory: (config) =>
      createAgentRun({
        ...config,
        streamFn: (_model, context) => {
          modelRequests++;
          if (modelRequests === 2) {
            usefulFeedback = JSON.stringify(context.messages);
            addLaterInput();
          }
          const result = modelRequests === 1
            ? { ...proposal, inputKeys: [wrongTaskKey] }
            : { ...proposal, inputKeys: [originalKey, liveKey] };
          const stream = createAssistantMessageEventStream();
          const message = usageReply({
            stopReason: "toolUse",
            content: [finishCall(`finish-${modelRequests}`, result)],
          });
          stream.push({ type: "done", reason: "toolUse", message });
          return stream;
        },
      }),
  });
  const definition = {
    name: "owner",
    description: "Synthetic Task owner",
    domain: "tests",
    systemPrompt: "Finish the synthetic Task once its explicit input scope is valid.",
    projectRoot: managerRoot,
    tools: [],
    model: fakeModel(),
    appLocal: true,
    projectId: "sample",
  };
  manager.register(definition);
  const agents = createTaskAgentRunner({ manager }, new Map([["sample/owner", definition]]));
  const f = await fixture(
    async () => proposal,
    "task",
    async ({ attempt }) => {
      const accepted = Promise.withResolvers<void>();
      const unsubscribe = attempt.onEvent((event, accept) => {
        if (event.type !== "app.task.requested") return;
        accept();
        unsubscribe();
        accepted.resolve();
      });
      const config = appTaskContext({
        appDir: "fixture",
        projectDir: "fixture",
        agent: "owner",
        resourceStore: f.store,
      });
      liveKey = "task:synthetic-live-input";
      const liveEvent = {
        type: "app.task.requested",
        source: "fixture",
        owner: "agent:owner",
        target: { appId: "sample", taskId: attempt.task.id },
        idempotencyKey: liveKey,
        data: {
          appId: "sample",
          taskId: attempt.task.id,
          idempotencyKey: liveKey,
          request: {
            id: "synthetic-live-input",
            source: { kind: "system", id: "fixture" },
            input: { kind: "message", data: {} },
          },
        },
      };
      observeAppTaskIntent(config, {
        appAgent: "owner",
        intent: { ...f.store.readTask(attempt.task.id)!.spec, id: attempt.task.id },
        admissionKey: liveKey,
        trigger: liveEvent,
      });
      f.bus.emit(liveEvent);
      await accepted.promise;
      proposal.inputKeys = [originalKey, liveKey];

      addLaterInput = () => {
        laterKey = "task:synthetic-later-input";
        observeAppTaskIntent(config, {
          appAgent: "owner",
          intent: { ...f.store.readTask(attempt.task.id)!.spec, id: attempt.task.id },
          admissionKey: laterKey,
          trigger: {
            ...liveEvent,
            idempotencyKey: laterKey,
            data: {
              ...liveEvent.data,
              idempotencyKey: laterKey,
              request: {
                id: "synthetic-later-input",
                source: { kind: "system", id: "fixture" },
                input: { kind: "message", data: {} },
              },
            },
          },
        });
      };
    },
    agents,
  );
  try {
    const original = f.admit("ask").item;
    originalKey = original.taskAdmissionKey!;
    wrongTaskKey = "task:synthetic-wrong-task-input";
    const config = appTaskContext({
      appDir: "fixture",
      projectDir: "fixture",
      agent: "owner",
      resourceStore: f.store,
    });
    observeAppTaskIntent(config, {
      appAgent: "owner",
      intent: {
        ...f.store.readTask(original.executionTaskId!)!.spec,
        id: "synthetic-wrong-task",
        agent: "reviewer",
      },
      admissionKey: wrongTaskKey,
      trigger: {
        type: "app.task.requested",
        source: "fixture",
        owner: "agent:reviewer",
        target: { appId: "sample", taskId: "synthetic-wrong-task" },
        idempotencyKey: wrongTaskKey,
        data: {
          appId: "sample",
          taskId: "synthetic-wrong-task",
          idempotencyKey: wrongTaskKey,
          request: {
            id: "synthetic-wrong-task-input",
            source: { kind: "system", id: "fixture" },
            input: { kind: "review", data: {} },
          },
        },
      },
    });
    await f.run(original.executionTaskId!);

    expect(modelRequests).toBe(2);
    expect(usefulFeedback).toContain(
      `finish() error: inputKeys contains input not outstanding on this Task: ${wrongTaskKey}`,
    );
    const taskTree = f.store.readTaskContext({
      taskIds: [original.executionTaskId!],
      admissionIds: [originalKey, liveKey, laterKey],
    });
    expect(taskTree.appTaskAdmissions?.[originalKey]?.feedback?.progress?.attemptId).toBeTruthy();
    expect(taskTree.appTaskAdmissions?.[liveKey]?.feedback?.progress?.attemptId).toBeTruthy();
    expect(taskTree.appTaskAdmissions?.[laterKey]?.feedback).toBeUndefined();
    expect(f.store.readTask(original.executionTaskId!)?.status.conditionIds).toEqual(["independent-review"]);
    const attempts = Object.values(taskTree.attempts ?? {});
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.acceptedResult).toMatchObject({
      inputKeys: [originalKey, liveKey],
      result: { artifact: "candidate" },
      acceptedLiveEventIds: [expect.any(Number)],
    });
    expect(laterKey).not.toBe("");
  } finally {
    await f.close();
    closeDb(managerRoot);
    rmSync(managerRoot, { recursive: true, force: true });
  }
});

test.each([
  ["retiring the only Condition", false, "requires at least one exact Condition"],
  ["retiring and redeclaring one Condition", true, "cannot retire and redeclare the same Condition"],
])("managed finish rejects %s and accepts a correction in the same execution", async (_case, redeclare, expectedError) => {
  const managerRoot = mkdtempSync(join(tmpdir(), "task-managed-settlement-"));
  let agentRuns = 0;
  let modelRequests = 0;
  let usefulFeedback = "";
  const retained = {
    id: "retained-review",
    type: "review.completed",
    subject: "change:candidate",
    expected: true,
    owner: "app:sample",
  };
  const replacement = { ...retained, id: "replacement-review", subject: "change:replacement" };
  const action = {
    kind: "retire-condition" as const,
    conditionId: retained.id,
    expectedConditionGeneration: 1,
    reason: "The original review route is obsolete",
  };
  const malformed = {
    state: "waiting" as const,
    summary: "Review route updated",
    facts: ["review:updated"],
    actions: [action],
    ...(redeclare ? { conditions: [retained] } : {}),
  };
  const corrected = redeclare
    ? { state: "waiting" as const, summary: "Existing review remains", facts: ["review:retained"] }
    : { ...malformed, conditions: [replacement] };
  const manager = new SubagentManager({
    persistDir: managerRoot,
    agentRunFactory: (config) => {
      agentRuns++;
      return createAgentRun({
      ...config,
      streamFn: (_model, context) => {
        modelRequests++;
        if (modelRequests === 2) usefulFeedback = JSON.stringify(context.messages);
        const result = modelRequests === 1 ? malformed : corrected;
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: "toolUse", message: usageReply({
          stopReason: "toolUse",
          content: [{
            type: "toolCall",
            id: `finish-${modelRequests}`,
            name: "finish",
            arguments: { status: "done", summary: result.summary, output: result },
          }],
        }) });
        return stream;
      },
    });
    },
  });
  const definition = {
    name: "owner",
    description: "Synthetic Task owner",
    domain: "tests",
    systemPrompt: "Correct a rejected final settlement without restarting the Task.",
    projectRoot: managerRoot,
    tools: [],
    model: fakeModel(),
    appLocal: true,
    projectId: "sample",
  };
  manager.register(definition);
  const agents = createTaskAgentRunner({ manager }, new Map([["sample/owner", definition]]));
  const f = await fixture(
    async () => corrected,
    "task",
    async ({ attempt }) => {
      await attempt.apply({ conditions: [retained] });
    },
    agents,
  );
  try {
    const input = f.admit("ask").item;
    await f.run(input.executionTaskId!);
    expect(agentRuns).toBe(1);
    expect(modelRequests).toBe(2);
    expect(usefulFeedback.toLowerCase()).toContain(expectedError.toLowerCase());
    expect(usefulFeedback).toContain("finish() error:");
    const tree = f.store.readTaskContext({ taskIds: [input.executionTaskId!] });
    const attempts = Object.values(tree.attempts ?? {});
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.acceptedResult).toBeDefined();
    expect(f.store.readTask(input.executionTaskId!)?.status).toMatchObject({
      phase: "waiting",
      conditionIds: [redeclare ? retained.id : replacement.id],
    });
  } finally {
    await f.close();
    closeDb(managerRoot);
    rmSync(managerRoot, { recursive: true, force: true });
  }
});

test("managed finish preflight rolls back an App request and publishes it exactly once after correction", async () => {
  const managerRoot = mkdtempSync(join(tmpdir(), "task-managed-request-rollback-"));
  let agentRuns = 0;
  let modelRequests = 0;
  let usefulFeedback = "";
  let runtime: Awaited<ReturnType<typeof fixture>> | undefined;
  const retained = {
    id: "retained-review",
    type: "review.completed",
    subject: "change:candidate",
    expected: true,
    owner: "app:sample",
  };
  const request = {
    id: "review",
    appId: "sample",
    input: { kind: "review", data: { outcome: "Review the candidate" } },
  };
  const action = {
    kind: "retire-condition" as const,
    conditionId: retained.id,
    expectedConditionGeneration: 1,
    reason: "Replace the retained review route",
  };
  const malformed = {
    state: "waiting" as const,
    summary: "Requested review while replacing its route",
    facts: ["review:requested"],
    requests: [request],
    conditions: [{ requestId: request.id }, retained],
    actions: [action],
  };
  const corrected = {
    state: "waiting" as const,
    summary: "Requested review and retained the existing route",
    facts: ["review:requested"],
    requests: [request],
    conditions: [{ requestId: request.id }, retained],
  };
  const manager = new SubagentManager({
    persistDir: managerRoot,
    agentRunFactory: (config) => {
      agentRuns++;
      return createAgentRun({
        ...config,
        streamFn: (_model, context) => {
          modelRequests++;
          if (modelRequests === 2) {
            usefulFeedback = JSON.stringify(context.messages);
            expect(listAppInboxItems(runtime!.db, { appId: "sample" }).filter(({ id }) => id !== "ask"))
              .toHaveLength(0);
            expect(runtime!.db.prepare("SELECT count(*) AS n FROM events WHERE event_type='app.input.requested'").get())
              .toEqual({ n: 0 });
          }
          const result = modelRequests === 1 ? malformed : corrected;
          const stream = createAssistantMessageEventStream();
          stream.push({ type: "done", reason: "toolUse", message: usageReply({
            stopReason: "toolUse",
            content: [{
              type: "toolCall",
              id: `finish-${modelRequests}`,
              name: "finish",
              arguments: { status: "done", summary: result.summary, output: result },
            }],
          }) });
          return stream;
        },
      });
    },
  });
  const definition = {
    name: "owner",
    description: "Synthetic Task owner",
    domain: "tests",
    systemPrompt: "Correct a rejected final settlement without restarting the Task.",
    projectRoot: managerRoot,
    tools: [],
    model: fakeModel(),
    appLocal: true,
    projectId: "sample",
  };
  manager.register(definition);
  const agents = createTaskAgentRunner({ manager }, new Map([["sample/owner", definition]]));
  runtime = await fixture(
    async () => corrected,
    "task",
    async ({ attempt }) => {
      await attempt.apply({ conditions: [retained] });
    },
    agents,
  );
  const f = runtime;
  try {
    const input = f.admit("ask").item;
    await f.run(input.executionTaskId!);
    expect(agentRuns).toBe(1);
    expect(modelRequests).toBe(2);
    expect(usefulFeedback).toContain("finish() error:");
    expect(usefulFeedback).toContain("cannot retire and redeclare the same Condition");
    expect(f.db.prepare("SELECT count(*) AS n FROM events WHERE event_type='app.input.requested'").get())
      .toEqual({ n: 1 });
    expect(listAppInboxItems(f.db, { appId: "sample" }).filter(({ id }) => id !== "ask"))
      .toHaveLength(1);
    const tree = f.store.readTaskContext({ taskIds: [input.executionTaskId!] });
    const attempts = Object.values(tree.attempts ?? {});
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.acceptedResult).toBeDefined();
    expect(f.store.readTask(input.executionTaskId!)?.status).toMatchObject({
      phase: "waiting",
      conditionIds: expect.arrayContaining([retained.id, expect.stringContaining("app-request:")]),
    });
  } finally {
    await f.close();
    closeDb(managerRoot);
    rmSync(managerRoot, { recursive: true, force: true });
  }
});

test("managed finish rejects a consumed live-event-only wait before closing the executor", async () => {
  const managerRoot = mkdtempSync(join(tmpdir(), "task-managed-live-route-"));
  let agentRuns = 0;
  let modelRequests = 0;
  let usefulFeedback = "";
  const condition = {
    id: "replacement-review",
    type: "review.completed",
    subject: "change:replacement",
    expected: true,
    owner: "app:sample",
  };
  const malformed = { state: "waiting" as const, summary: "Accepted the live input", facts: ["input:accepted"] };
  const corrected = { ...malformed, conditions: [condition] };
  const manager = new SubagentManager({
    persistDir: managerRoot,
    agentRunFactory: (config) => {
      agentRuns++;
      return createAgentRun({
        ...config,
        streamFn: (_model, context) => {
          modelRequests++;
          if (modelRequests === 2) usefulFeedback = JSON.stringify(context.messages);
          const result = modelRequests === 1 ? malformed : corrected;
          const stream = createAssistantMessageEventStream();
          stream.push({ type: "done", reason: "toolUse", message: usageReply({
            stopReason: "toolUse",
            content: [{
              type: "toolCall",
              id: `finish-${modelRequests}`,
              name: "finish",
              arguments: { status: "done", summary: result.summary, output: result },
            }],
          }) });
          return stream;
        },
      });
    },
  });
  const definition = {
    name: "owner",
    description: "Synthetic Task owner",
    domain: "tests",
    systemPrompt: "Correct a rejected final settlement without restarting the Task.",
    projectRoot: managerRoot,
    tools: [],
    model: fakeModel(),
    appLocal: true,
    projectId: "sample",
  };
  manager.register(definition);
  const agents = createTaskAgentRunner({ manager }, new Map([["sample/owner", definition]]));
  const f = await fixture(
    async () => corrected,
    "task",
    async ({ attempt }) => {
      const accepted = Promise.withResolvers<void>();
      const unsubscribe = attempt.onEvent((event, accept) => {
        if (event.type !== "app.task.requested") return;
        accept();
        unsubscribe();
        accepted.resolve();
      });
      const config = appTaskContext({ appDir: "fixture", projectDir: "fixture", agent: "owner", resourceStore: f.store });
      const liveKey = "task:synthetic-live-route";
      const liveEvent = {
        type: "app.task.requested",
        source: "fixture",
        owner: "agent:owner",
        target: { appId: "sample", taskId: attempt.task.id },
        idempotencyKey: liveKey,
        data: {
          appId: "sample",
          taskId: attempt.task.id,
          idempotencyKey: liveKey,
          request: { id: "synthetic-live-route", source: { kind: "system", id: "fixture" }, input: { kind: "message", data: {} } },
        },
      };
      observeAppTaskIntent(config, {
        appAgent: "owner",
        intent: { ...f.store.readTask(attempt.task.id)!.spec, id: attempt.task.id },
        admissionKey: liveKey,
        trigger: liveEvent,
      });
      f.bus.emit(liveEvent);
      await accepted.promise;
    },
    agents,
  );
  try {
    const input = f.admit("ask").item;
    await f.run(input.executionTaskId!);
    expect(agentRuns).toBe(1);
    expect(modelRequests).toBe(2);
    expect(usefulFeedback).toContain("finish() error:");
    expect(usefulFeedback).toContain("requires at least one exact Condition");
    const tree = f.store.readTaskContext({ taskIds: [input.executionTaskId!] });
    const attempts = Object.values(tree.attempts ?? {});
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.acceptedResult?.acceptedLiveEventIds).toHaveLength(1);
    expect(f.store.readTask(input.executionTaskId!)?.status).toMatchObject({
      phase: "waiting",
      conditionIds: [condition.id],
    });
  } finally {
    await f.close();
    closeDb(managerRoot);
    rmSync(managerRoot, { recursive: true, force: true });
  }
});

test("managed finish refreshes accepted live events when a rejected waiting proposal is followed by incomplete", async () => {
  const managerRoot = mkdtempSync(join(tmpdir(), "task-managed-rejected-waiting-incomplete-"));
  let agentRuns = 0;
  let modelRequests = 0;
  let usefulFeedback = "";
  let emitLiveInput: (() => Promise<void>) | undefined;
  const rejected = {
    state: "waiting" as const,
    summary: "Waiting after an invalid update",
    facts: ["update:invalid"],
    communication: [{ id: "invalid-update", inputId: "missing-input", message: "This cannot be delivered" }],
  };
  const incomplete = {
    state: "incomplete" as const,
    summary: "The correction could not be completed",
    facts: ["correction:incomplete"],
  };
  const manager = new SubagentManager({
    persistDir: managerRoot,
    agentRunFactory: (config) => {
      agentRuns++;
      return createAgentRun({
        ...config,
        streamFn: (_model, context) => {
          modelRequests++;
          const request = modelRequests;
          const result = request === 1 ? rejected : incomplete;
          const stream = createAssistantMessageEventStream();
          const finish = () => stream.push({ type: "done", reason: "toolUse", message: usageReply({
            stopReason: "toolUse",
            content: [{
              type: "toolCall",
              id: `finish-${request}`,
              name: "finish",
              arguments: {
                status: "done",
                summary: result.summary,
                output: result,
              },
            }],
          }) });
          if (request === 1) finish();
          else {
            usefulFeedback = JSON.stringify(context.messages);
            void emitLiveInput?.().then(finish);
          }
          return stream;
        },
      });
    },
  });
  const definition = {
    name: "owner",
    description: "Synthetic Task owner",
    domain: "tests",
    systemPrompt: "Report incomplete if the rejected settlement cannot be corrected.",
    projectRoot: managerRoot,
    tools: [],
    model: fakeModel(),
    appLocal: true,
    projectId: "sample",
  };
  manager.register(definition);
  const agents = createTaskAgentRunner({ manager }, new Map([["sample/owner", definition]]));
  const f = await fixture(
    async () => incomplete,
    "task",
    async ({ attempt }) => {
      const accepted = Promise.withResolvers<void>();
      const unsubscribe = attempt.onEvent((event, accept) => {
        if (event.type !== "app.task.requested") return;
        accept();
        unsubscribe();
        accepted.resolve();
      });
      emitLiveInput = () => {
        const liveKey = "task:after-rejected-waiting";
        const liveEvent = {
          type: "app.task.requested",
          source: "fixture",
          owner: "agent:owner",
          target: { appId: "sample", taskId: attempt.task.id },
          idempotencyKey: liveKey,
          data: {
            appId: "sample",
            taskId: attempt.task.id,
            idempotencyKey: liveKey,
            request: {
              id: "after-rejected-waiting",
              source: { kind: "system", id: "fixture" },
              input: { kind: "message", data: {} },
            },
          },
        };
        observeAppTaskIntent(
          appTaskContext({ appDir: "fixture", projectDir: "fixture", agent: "owner", resourceStore: f.store }),
          {
            appAgent: "owner",
            intent: { ...f.store.readTask(attempt.task.id)!.spec, id: attempt.task.id },
            admissionKey: liveKey,
            trigger: liveEvent,
          },
        );
        f.bus.emit(liveEvent);
        return accepted.promise;
      };
    },
    agents,
  );
  try {
    const input = f.admit("ask").item;
    await f.run(input.executionTaskId!);
    expect(agentRuns).toBe(1);
    expect(modelRequests).toBe(2);
    expect(usefulFeedback).toContain("finish() error:");
    expect(usefulFeedback).toContain("missing-input");
    const tree = f.store.readTaskContext({ taskIds: [input.executionTaskId!] });
    const attempts = Object.values(tree.attempts ?? {});
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.acceptedResult).toMatchObject({
      state: "incomplete",
      acceptedLiveEventIds: [expect.any(Number)],
    });
  } finally {
    await f.close();
    closeDb(managerRoot);
    rmSync(managerRoot, { recursive: true, force: true });
  }
});

test("managed finish pins an empty accepted-live-event snapshot across executor closure", async () => {
  const managerRoot = mkdtempSync(join(tmpdir(), "task-managed-empty-live-snapshot-"));
  const condition = {
    id: "independent-review",
    type: "review.completed",
    subject: "change:candidate",
    expected: true,
    owner: "app:sample",
  };
  const result = { state: "waiting" as const, summary: "Waiting for review", facts: [], conditions: [condition] };
  let emitted = false;
  const manager = new SubagentManager({
    persistDir: managerRoot,
    agentRunFactory: (config) => createAgentRun({
      ...config,
      streamFn: () => {
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: "toolUse", message: usageReply({
          stopReason: "toolUse",
          content: [{
            type: "toolCall",
            id: "finish",
            name: "finish",
            arguments: { status: "done", summary: result.summary, output: result },
          }],
        }) });
        return stream;
      },
    }),
  });
  const definition = {
    name: "owner",
    description: "Synthetic Task owner",
    domain: "tests",
    systemPrompt: "Wait for review.",
    projectRoot: managerRoot,
    tools: [],
    model: fakeModel(),
    appLocal: true,
    projectId: "sample",
  };
  manager.register(definition);
  const agents = createTaskAgentRunner({ manager }, new Map([["sample/owner", definition]]));
  const f = await fixture(
    async () => result,
    "task",
    async (input) => {
      input.attempt.onEvent((event, accept) => {
        if (event.type === "app.task.requested") accept();
      });
      const validate = input.validateResult!;
      input.validateResult = (proposal) => {
        const problem = validate(proposal);
        if (problem !== null || emitted) return problem;
        emitted = true;
        const liveKey = "task:after-preflight";
        const liveEvent = {
          type: "app.task.requested",
          source: "fixture",
          owner: "agent:owner",
          target: { appId: "sample", taskId: input.attempt.task.id },
          idempotencyKey: liveKey,
          data: {
            appId: "sample",
            taskId: input.attempt.task.id,
            idempotencyKey: liveKey,
            request: { id: "after-preflight", source: { kind: "system", id: "fixture" }, input: { kind: "message", data: {} } },
          },
        };
        observeAppTaskIntent(
          appTaskContext({ appDir: "fixture", projectDir: "fixture", agent: "owner", resourceStore: f.store }),
          {
            appAgent: "owner",
            intent: { ...f.store.readTask(input.attempt.task.id)!.spec, id: input.attempt.task.id },
            admissionKey: liveKey,
            trigger: liveEvent,
          },
        );
        f.bus.emit(liveEvent);
        return null;
      };
    },
    agents,
  );
  try {
    const input = f.admit("ask").item;
    await f.run(input.executionTaskId!);
    const tree = f.store.readTaskContext({ taskIds: [input.executionTaskId!] });
    const attempts = Object.values(tree.attempts ?? {});
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.acceptedResult?.acceptedLiveEventIds).toBeUndefined();
    expect(f.store.readTrigger(input.executionTaskId!)?.events).toHaveLength(2);
    expect(f.store.readTask(input.executionTaskId!)?.status).toMatchObject({
      phase: "pending",
      conditionIds: [condition.id],
    });
  } finally {
    await f.close();
    closeDb(managerRoot);
    rmSync(managerRoot, { recursive: true, force: true });
  }
});

test("managed finish pins retained reviewAt across executor closure", async () => {
  const managerRoot = mkdtempSync(join(tmpdir(), "task-managed-review-at-"));
  const startedAt = Date.parse("2026-11-10T00:00:00Z");
  const due = startedAt + 1_000;
  setSystemTime(startedAt);
  let agentRuns = 0;
  let modelRequests = 0;
  let beforeAgentRuns = 0;
  const manager = new SubagentManager({
    persistDir: managerRoot,
    agentRunFactory: (config) => {
      agentRuns++;
      return createAgentRun({
        ...config,
        streamFn: () => {
          modelRequests++;
          const result = agentRuns === 1
            ? { state: "waiting" as const, summary: "Scheduled review", facts: ["review:scheduled"], reviewAt: due }
            : { state: "waiting" as const, summary: "Retained scheduled review", facts: ["review:retained"] };
          const stream = createAssistantMessageEventStream();
          stream.push({ type: "done", reason: "toolUse", message: usageReply({
            stopReason: "toolUse",
            content: [{
              type: "toolCall",
              id: `finish-${modelRequests}`,
              name: "finish",
              arguments: { status: "done", summary: result.summary, output: result },
            }],
          }) });
          return stream;
        },
      });
    },
  });
  const definition = {
    name: "owner",
    description: "Synthetic Task owner",
    domain: "tests",
    systemPrompt: "Retain the scheduled review.",
    projectRoot: managerRoot,
    tools: [],
    model: fakeModel(),
    appLocal: true,
    projectId: "sample",
  };
  manager.register(definition);
  const agents = createTaskAgentRunner({ manager }, new Map([["sample/owner", definition]]));
  const f = await fixture(
    async () => ({ state: "waiting", summary: "Retained scheduled review", facts: [] }),
    "task",
    async (input) => {
      beforeAgentRuns++;
      if (beforeAgentRuns !== 2) return;
      const validate = input.validateResult!;
      input.validateResult = (result) => {
        const problem = validate(result);
        if (problem === null) setSystemTime(due + 1);
        return problem;
      };
    },
    agents,
  );
  try {
    const first = f.admit("ask").item;
    await f.run(first.executionTaskId!);
    expect(f.store.readTask(first.executionTaskId!)?.status.reviewAt).toBe(due);
    const followUpKey = "task:review-at-follow-up";
    observeAppTaskIntent(
      appTaskContext({ appDir: "fixture", projectDir: "fixture", agent: "owner", resourceStore: f.store }),
      {
        appAgent: "owner",
        intent: { ...f.store.readTask(first.executionTaskId!)!.spec, id: first.executionTaskId! },
        admissionKey: followUpKey,
        trigger: {
          type: "app.task.requested",
          source: "fixture",
          owner: "agent:owner",
          target: { appId: "sample", taskId: first.executionTaskId! },
          idempotencyKey: followUpKey,
          data: {
            appId: "sample",
            taskId: first.executionTaskId!,
            idempotencyKey: followUpKey,
            request: { id: "review-at-follow-up", source: { kind: "system", id: "fixture" }, input: { kind: "message", data: {} } },
          },
        },
      },
    );
    await f.run(first.executionTaskId!);
    expect(agentRuns).toBe(2);
    expect(modelRequests).toBe(2);
    const tree = f.store.readTaskContext({ taskIds: [first.executionTaskId!] });
    const attempts = Object.values(tree.attempts ?? {});
    expect(attempts).toHaveLength(2);
    expect(attempts.at(-1)?.acceptedResult).toMatchObject({ state: "waiting", reviewAt: due });
    expect(f.store.readTask(first.executionTaskId!)?.status).toMatchObject({ phase: "pending", reviewAt: due });
  } finally {
    setSystemTime();
    await f.close();
    closeDb(managerRoot);
    rmSync(managerRoot, { recursive: true, force: true });
  }
});

test.each(["retire action", "condition and communication batch"] as const)("managed finish preflight replays a journaled %s before validating the corrected settlement", async (replay) => {
  const managerRoot = mkdtempSync(join(tmpdir(), "task-managed-action-replay-"));
  let modelRequests = 0;
  let usefulFeedback = "";
  const retained = {
    id: "retained-review",
    type: "review.completed",
    subject: "change:candidate",
    expected: true,
    owner: "app:sample",
  };
  const replacement = { ...retained, id: "replacement-review", subject: "change:replacement" };
  const action = {
    kind: "retire-condition" as const,
    conditionId: retained.id,
    expectedConditionGeneration: 1,
    reason: "The original review route is obsolete",
  };
  const original = {
    conditions: [retained],
    ...(replay === "condition and communication batch"
      ? { communication: [{ id: "review-started", inputId: "ask", message: "The review was requested." }] }
      : {}),
  };
  const malformed = {
    state: "waiting" as const,
    summary: "The obsolete review was retired",
    facts: ["review:retired"],
    ...(replay === "retire action" ? { actions: [action] } : original),
  };
  const corrected = {
    ...malformed,
    conditions: [replacement],
  };
  const manager = new SubagentManager({
    persistDir: managerRoot,
    agentRunFactory: (config) => createAgentRun({
      ...config,
      streamFn: (_model, context) => {
        modelRequests++;
        if (modelRequests > 2) throw new Error("Unexpected extra scripted model request");
        if (modelRequests === 2) usefulFeedback = JSON.stringify(context.messages);
        const result = modelRequests === 1 ? malformed : corrected;
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: "toolUse", message: usageReply({
          stopReason: "toolUse",
          content: [{
            type: "toolCall",
            id: `finish-${modelRequests}`,
            name: "finish",
            arguments: { status: "done", summary: result.summary, output: result },
          }],
        }) });
        return stream;
      },
    }),
  });
  const definition = {
    name: "owner",
    description: "Synthetic Task owner",
    domain: "tests",
    systemPrompt: "Correct a rejected final settlement without restarting the Task.",
    projectRoot: managerRoot,
    tools: [],
    model: fakeModel(),
    appLocal: true,
    projectId: "sample",
  };
  manager.register(definition);
  const agents = createTaskAgentRunner({ manager }, new Map([["sample/owner", definition]]));
  const f = await fixture(
    async () => corrected,
    "task",
    async ({ attempt }) => {
      await attempt.apply(original);
      await attempt.apply({ actions: [action], facts: ["review:retired"] });
    },
    agents,
  );
  try {
    const input = f.admit("ask").item;
    await f.run(input.executionTaskId!);
    expect(modelRequests).toBe(2);
    expect(usefulFeedback).toContain("finish() error:");
    expect(usefulFeedback).toContain("requires at least one exact Condition");
    const tree = f.store.readTaskContext({ taskIds: [input.executionTaskId!] });
    const attempts = Object.values(tree.attempts ?? {});
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.acceptedResult).toMatchObject({ state: "waiting" });
    expect(f.store.readTask(input.executionTaskId!)?.status).toMatchObject({
      phase: "waiting",
      conditionIds: [replacement.id],
    });
    expect(
      listAppConversationMessages(f.db, "sample", "discussion")
        .filter(({ author }) => author.kind === "agent")
        .map(({ text }) => text),
    ).toEqual(replay === "condition and communication batch" ? ["The review was requested."] : []);
  } finally {
    await f.close();
    closeDb(managerRoot);
    rmSync(managerRoot, { recursive: true, force: true });
  }
});

test("managed finish rejects an undeclared request Condition and accepts a correction in the same execution", async () => {
  const managerRoot = mkdtempSync(join(tmpdir(), "task-managed-request-condition-"));
  let modelRequests = 0;
  let usefulFeedback = "";
  const replacement = {
    id: "replacement-review",
    type: "review.completed",
    subject: "change:replacement",
    expected: true,
    owner: "app:sample",
  };
  const malformed = {
    state: "waiting" as const,
    summary: "Waiting for an undeclared review request",
    facts: ["review:pending"],
    conditions: [{ requestId: "unknown" }],
  };
  const corrected = { ...malformed, conditions: [replacement] };
  const manager = new SubagentManager({
    persistDir: managerRoot,
    agentRunFactory: (config) => createAgentRun({
      ...config,
      streamFn: (_model, context) => {
        modelRequests++;
        if (modelRequests === 2) usefulFeedback = JSON.stringify(context.messages);
        const result = modelRequests === 1 ? malformed : corrected;
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: "toolUse", message: usageReply({
          stopReason: "toolUse",
          content: [{
            type: "toolCall",
            id: `finish-${modelRequests}`,
            name: "finish",
            arguments: { status: "done", summary: result.summary, output: result },
          }],
        }) });
        return stream;
      },
    }),
  });
  const definition = {
    name: "owner",
    description: "Synthetic Task owner",
    domain: "tests",
    systemPrompt: "Correct a rejected final settlement without restarting the Task.",
    projectRoot: managerRoot,
    tools: [],
    model: fakeModel(),
    appLocal: true,
    projectId: "sample",
  };
  manager.register(definition);
  const agents = createTaskAgentRunner({ manager }, new Map([["sample/owner", definition]]));
  const f = await fixture(async () => corrected, "task", undefined, agents);
  try {
    const input = f.admit("ask").item;
    await f.run(input.executionTaskId!);
    expect(modelRequests).toBe(2);
    expect(usefulFeedback).toContain("finish() error:");
    expect(usefulFeedback).toContain("Condition refers to undeclared request unknown");
    const tree = f.store.readTaskContext({ taskIds: [input.executionTaskId!] });
    const attempts = Object.values(tree.attempts ?? {});
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.acceptedResult).toBeDefined();
    expect(f.store.readTask(input.executionTaskId!)?.status).toMatchObject({
      phase: "waiting",
      conditionIds: [replacement.id],
    });
  } finally {
    await f.close();
    closeDb(managerRoot);
    rmSync(managerRoot, { recursive: true, force: true });
  }
});

test("final Task acceptance can stay quiet and open without a reason; closure still requires an explanation", async () => {
  const accept = {
    id: "accept",
    inputId: "ask",
    requestUpdates: [{ id: "scope", expectedRevision: 0, scope: "Test the change", disposition: "open" as const }],
  };
  const proposal = {
    state: "waiting" as const,
    summary: "Accepted the ask; waiting for the test environment",
    facts: [],
    communication: [accept],
    conditions: [
      { id: "environment", type: "environment.ready", subject: "environment:test", expected: true, owner: "app:sample" },
    ],
  };
  let retainedRead: TaskAttempt["read"]["communication"];
  const f = await fixture(
    async (attempt) => {
      retainedRead = attempt.read.communication;
      await expect(retainedRead!("ask")).resolves.toMatchObject({ id: "discussion" });
      return proposal;
    },
    "task",
    async ({ validateResult }) => {
      expect(validateResult!(proposal)).toBeNull();
      // A closure must explain both its disposition and the outcome to the human.
      for (const explanation of [{ message: "Tested" }, { reason: "Tests passed" }]) {
        const { message, reason } = explanation;
        expect(
          validateResult!({
            ...proposal,
            communication: [
              accept,
              {
                id: "close",
                inputId: "ask",
                ...(message ? { message } : {}),
                requestUpdates: [
                  { id: "scope", expectedRevision: 1, disposition: "fulfilled", ...(reason ? { reason } : {}) },
                ],
              },
            ],
          }),
        ).toContain("Request closure requires a reason and Conversation explanation");
      }
      expect(readConversationRequest(f.db, "sample", "discussion", "scope")).toBeNull();
    },
  );
  try {
    const item = f.admit("ask").item;
    await f.run(item.executionTaskId!);
    expect(f.store.readTask(item.executionTaskId!)?.status).toMatchObject({ phase: "waiting" });
    expect(readConversationRequest(f.db, "sample", "discussion", "scope")).toMatchObject({
      status: "open",
      revision: 1,
      scope: "Test the change",
    });
    expect(f.store.readTrigger(item.executionTaskId!)).toBeNull();
    expect(
      listAppConversationMessages(f.db, "sample", "discussion").filter(({ author }) => author.kind === "agent"),
    ).toEqual([]);
    await expect(retainedRead!("ask")).rejects.toThrow("Task attempt is closed");
  } finally {
    await f.close();
  }
});

test("a reply to a common Task publication retains Topic and Task navigation without transport knowledge", async () => {
  let replyTo: string | undefined;
  let topicId: string | undefined;
  const f = await fixture(async (attempt) => {
    if (!replyTo)
      return {
        state: "converged",
        summary: "Explained the change",
        facts: [],
        communication: [
          { id: "explain", inputId: "ask", message: "Here is the change.", topic: { kind: "new", title: "Change" } },
        ],
      };
    expect(attempt.events.inputs?.[0]?.communication).toMatchObject({
      conversationId: "discussion",
      inReplyTo: replyTo,
      topicId,
    });
    expect(attempt.events.communication?.[0]?.current).toMatchObject({ replyTo, topicId });
    expect(attempt.events.communication?.[0]?.messages.some(({ id }) => id === replyTo)).toBe(true);
    return {
      state: "converged",
      summary: "Answered refinement",
      facts: [],
      communication: [{ id: "refinement", inputId: "followup", message: "Here is the detail." }],
    };
  }, "task");
  try {
    const original = f.admit("ask").item;
    await f.run(original.executionTaskId!);
    const message = listAppConversationMessages(f.db, "sample", "discussion").find(
      ({ author }) => author.kind === "agent",
    )!;
    replyTo = message.id;
    topicId = message.metadata?.topicId;
    expect(replyTo).toMatch(/^task-message:/);
    expect(topicId).toMatch(/^task-topic:/);
    expect(message.metadata?.taskRefs).toMatchObject([{ appId: "sample", taskId: original.executionTaskId! }]);
    expect(readConversationMessageTopicId(f.db, "sample", "discussion", replyTo)).toBe(topicId);
    expect(readConversationMessageTopicId(f.db, "sample", "other-discussion", replyTo)).toBeNull();
    const followup = f.inbox.host.admit({
      id: "followup",
      appId: "sample",
      conversationId: "discussion",
      conversationSequence: 2,
      source: { kind: "human", id: "followup" },
      replyToSourceId: replyTo,
      input: { kind: "message", data: { message: "Please explain that detail" } },
    }).item;
    expect(followup.executionTaskId).toBe(original.executionTaskId);
    await f.run(followup.executionTaskId!);
    const messages = listAppConversationMessages(f.db, "sample", "discussion").filter(
      ({ author }) => author.kind === "agent",
    );
    expect(messages.map(({ text }) => text)).toEqual(["Here is the change.", "Here is the detail."]);
    expect(messages[1]?.metadata?.topicId).toBe(topicId);
  } finally {
    await f.close();
  }
});

test("accepted Topic decisions persist across same-input messages and Request updates", async () => {
  for (const selection of ["new", "existing", "none"] as const) {
    let replyTo: string | undefined;
    let originalTopic: string | undefined;
    const f = await fixture(async () => {
      if (!replyTo)
        return {
          state: "waiting",
          reviewAt: Date.now() + 60_000,
          summary: "Opened the replied-to Topic",
          facts: [],
          communication: [
            {
              id: "open",
              inputId: "ask",
              message: "Topic B",
              topic: { kind: "new", title: "Topic B" },
              requestUpdates: Array.from({ length: 8 }, (_, index) => ({
                id: `scope-${index}`,
                expectedRevision: 0,
                scope: `initial-${index}`,
                disposition: "open" as const,
              })),
            },
          ],
        };
      const topic =
        selection === "new"
          ? { kind: "new" as const, title: "Topic C" }
          : selection === "existing"
            ? { kind: "existing" as const, id: "topic-c" }
            : { kind: "none" as const };
      return {
        state: "waiting",
          reviewAt: Date.now() + 60_000,
        summary: `Applied ${selection} Topic decision`,
        facts: [],
        communication: [
          {
            id: "choose",
            inputId: "followup",
            message: "Choose destination",
            topic,
            requestUpdates: Array.from({ length: 8 }, (_, index) => ({
              id: `scope-${index}`,
              expectedRevision: 1,
              scope: String(index).repeat(2_000),
              disposition: "open" as const,
              reason: "r".repeat(2_000),
            })),
          },
          {
            id: "continue",
            inputId: "followup",
            message: "Continue at destination",
            requestUpdates: Array.from({ length: 8 }, (_, index) => ({
              id: `scope-${index}`,
              expectedRevision: 2,
              scope: `updated-${index}`,
              disposition: "open" as const,
            })),
          },
        ],
      };
    }, "task");
    try {
      const original = f.admit("ask").item;
      await f.run(original.executionTaskId!);
      const parent = listAppConversationMessages(f.db, "sample", "discussion").find(({ text }) => text === "Topic B")!;
      replyTo = parent.id;
      originalTopic = parent.metadata?.topicId;
      if (selection === "existing")
        createConversationTopic(f.db, {
          id: "topic-c",
          appId: "sample",
          conversationId: "discussion",
          title: "Topic C",
          openedBy: "human",
          originMessageId: "topic-c-origin",
        });
      const followup = f.inbox.host.admit({
        id: "followup",
        appId: "sample",
        conversationId: "discussion",
        conversationSequence: 2,
        source: { kind: "human", id: "followup" },
        replyToSourceId: replyTo,
        input: { kind: "message", data: { message: "Move this discussion" } },
      }).item;
      await f.run(followup.executionTaskId!);
      const messages = listAppConversationMessages(f.db, "sample", "discussion");
      const chosen = messages.find(({ text }) => text === "Choose destination")!;
      const continued = messages.find(({ text }) => text === "Continue at destination")!;
      const expected = selection === "none" ? undefined : chosen.metadata?.topicId;
      expect(expected).not.toBe(selection === "none" ? originalTopic : undefined);
      expect(continued.metadata?.topicId).toBe(expected);
      expect(readConversationRequest(f.db, "sample", "discussion", "scope-0")).toMatchObject({
        revision: 3,
        scope: "updated-0",
        ...(expected ? { topicId: expected } : {}),
      });
      if (selection === "none")
        expect(readConversationRequest(f.db, "sample", "discussion", "scope-0")?.topicId).toBeUndefined();
      expect(f.db.prepare("SELECT count(*) AS n FROM events WHERE event_type = 'app.task.communication.updated'").get())
        .toEqual({ n: 0 });
      expect(readConversationInputTopicId(f.db, getAppInboxItem(f.db, "followup")!)).toBe(expected);
    } finally {
      await f.close();
    }
  }
});

test("maximal Request scopes retain message history, reply links and exact receipts across restart", async () => {
  const communication: TaskCommunication = {
    id: "large-acceptance",
    inputId: "ask",
    message: "All eight asks have been accepted.",
    topic: { kind: "new", title: "Requested work" },
    requestUpdates: Array.from({ length: 8 }, (_, index) => ({
      id: `ask-${index}`,
      expectedRevision: 0,
      disposition: "open",
      scope: String(index).repeat(2000),
      reason: "r".repeat(2000),
    })),
  };
  let calls = 0;
  let messageId: string | undefined;
  let topicId: string | undefined;
  const f = await fixture(async (attempt) => {
    calls++;
    const receipt = await attempt.apply({
      // A different batch on retry exercises per-operation journal replay,
      // rather than returning the whole prior batch's saved receipt.
      communication: calls === 1 ? [communication] : [
        communication,
        {
          id: "additional-ask",
          inputId: "ask",
          requestUpdates: [{ id: "extra", expectedRevision: 0, scope: "Additional work", disposition: "open" }],
        },
      ],
    });
    const accepted = receipt.communication![0]!;
    expect(accepted.requests?.map(({ scope }) => scope)).toEqual(
      communication.requestUpdates!.map(({ scope }) => scope),
    );
    if (calls === 1) {
      messageId = accepted.messageId;
      topicId = readConversationMessageTopicId(f.db, "sample", "discussion", messageId!)!;
      throw new Error("Interrupted after large publication");
    }
    expect(accepted.messageId).toBe(messageId);
    expect(await attempt.read.communication!("ask")).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({ id: messageId, text: communication.message, metadata: expect.objectContaining({ topicId }) }),
      ]),
    });
    return {
      state: "waiting",
      summary: "Scope retained; waiting for environment",
      facts: [],
      conditions: [
        { id: "environment", type: "environment.ready", subject: "environment:test", expected: true, owner: "app:sample" },
      ],
    };
  });
  try {
    f.admit("ask");
    await f.run();
    expect(f.store.readTask("work")?.status.executionFailures).toBe(1);
    expect(f.store.readTask("work")?.status.summary).toContain("Interrupted after large publication");
    expect(topicId).toMatch(/^task-topic:/);
    await f.reopen();
    makeTaskRetryDue(f.store, "work");
    await f.run();
    expect(f.store.readTask("work")?.status.phase).toBe("waiting");
    expect(calls).toBe(2);
    const messages = listAppConversationMessages(f.db, "sample", "discussion").filter(
      ({ author }) => author.kind === "agent",
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: messageId,
      text: communication.message,
      replyTo: "ask",
      metadata: { topicId, communicationId: communication.id, taskRefs: [{ appId: "sample", taskId: "work" }] },
    });
    expect(readConversationMessageTopicId(f.db, "sample", "discussion", messageId!)).toBe(topicId);
  } finally {
    await f.close();
  }
});

test("finish preflight and settlement share the communication limit after adding an implicit response", async () => {
  const communication: TaskCommunication[] = Array.from({ length: 8 }, (_, index) => ({
    id: `accept-${index}`,
    inputId: "ask",
    topic: { kind: "none" },
  }));
  const proposal = { state: "converged" as const, summary: "Accepted", facts: [], communication, response: "Accepted." };
  const corrected = { ...proposal, communication: communication.slice(0, 7) };
  const f = await fixture(
    async () => corrected,
    "task",
    async ({ validateResult }) => {
      expect(validateResult!(proposal)).toContain("Task changes");
      expect(validateResult!(corrected)).toBeNull();
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM conversation_requests").get()?.n).toBe(0);
      expect(
        f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'conversation.message.created'").get()?.n,
      ).toBe(0);
    },
  );
  try {
    const input = f.admit("ask").item;
    await f.run(input.executionTaskId!);
    expect(f.store.readTask(input.executionTaskId!)?.status.phase).toBe("converged");
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM conversation_requests").get()?.n).toBe(0);
    expect(
      listAppConversationMessages(f.db, "sample", "discussion")
        .filter(({ author }) => author.kind === "agent")
        .map(({ text }) => text),
    ).toEqual(["Accepted."]);
  } finally {
    await f.close();
  }
});

test("loaded dependency reads resolve exact answers by App identity without an App path or injected database", async () => {
  const f = await fixture(async () => ({ state: "converged", summary: "The requested work is done", facts: [] }));
  try {
    f.admit("identity-only");
    await f.run();
    const item = f.inbox.host.get("identity-only")!;
    const capability = createAppTaskCapability({ bus: f.bus });
    expect(await capability.readDependency({
      appId: "sample", dependency: { kind: "task", id: "work" }, admissionKey: item.taskAdmissionKey,
    })).toMatchObject({ status: "done", summary: "The requested work is done" });
  } finally {
    await f.close();
  }
});

test("an open accepted Request rejects convergence in preflight and settlement without losing the input", async () => {
  const proposal = {
    state: "converged" as const, summary: "Premature completion", response: "Still working", facts: [],
    communication: [{ id: "accept-open", inputId: "ask", requestUpdates: [
      { id: "promise", expectedRevision: 0, scope: "Implement and verify both cases", disposition: "open" as const },
    ] }],
  };
  let phase: "invalid" | "waiting" | "finished" = "invalid";
  const f = await fixture(async () => phase === "invalid" ? proposal : phase === "waiting"
    ? { ...proposal, state: "waiting", response: undefined, summary: "Verification remains", reviewAt: Date.now() + 60_000 }
    : { state: "converged", summary: "Both cases verified", facts: [], communication: [{
        id: "finish-promise", inputId: "ask", message: "Both cases passed verification.",
        requestUpdates: [{ id: "promise", expectedRevision: 1, disposition: "fulfilled", reason: "Both cases verified" }],
      }] }, "task", async ({ validateResult }) => {
    if (phase !== "invalid") return;
    expect(validateResult!(proposal)).toContain("promise remains open");
    expect(readConversationRequest(f.db, "sample", "discussion", "promise")).toBeNull();
  });
  try {
    const item = f.admit("ask").item;
    const id = item.executionTaskId!;
    await f.run(id);
    expect(f.store.readTask(id)?.status.executionFailures).toBe(1);
    expect(getAppInboxItem(f.db, "ask")?.status).not.toBe("done");
    expect(readConversationRequest(f.db, "sample", "discussion", "promise")).toBeNull();
    expect(listAppConversationMessages(f.db, "sample", "discussion").filter(({ author }) => author.kind === "agent")).toEqual([]);
    phase = "waiting";
    makeTaskRetryDue(f.store, id);
    await f.run(id);
    expect(readConversationRequest(f.db, "sample", "discussion", "promise")?.status).toBe("open");
    expect(getAppInboxItem(f.db, "ask")?.status).not.toBe("done");
    await f.reopen();
    phase = "finished";
    setSystemTime(f.store.readTask(id)!.status.reviewAt! + 1);
    await f.run(id);
    expect(readConversationRequest(f.db, "sample", "discussion", "promise")?.status).toBe("closed");
    expect(getAppInboxItem(f.db, "ask")?.status).toBe("done");
  } finally { setSystemTime(); await f.close(); }
});

test.each(["default", "original-only"] as const)("live Requests respect %s input scope in preflight, settlement and restart", async (scope) => {
  const proposal = {
    state: "converged" as const, summary: "Scoped completion", response: "Finished", facts: [],
    ...(scope === "original-only" ? { inputKeys: ["task:ask"] } : {}),
  };
  const f = await fixture(async () => proposal, undefined, async ({ attempt, validateResult }) => {
    const accepted = Promise.withResolvers<void>();
    const unsubscribe = attempt.onEvent((event, accept) => {
      if (event.type !== "app.task.requested") return;
      accept();
      unsubscribe();
      accepted.resolve();
    });
    const live = f.admit("live", "message", "discussion", 2).item;
    expect(live.taskAdmissionKey).toBe("task:live");
    // Production inbox admission delivers the canonical request after commit.
    await accepted.promise;
    await attempt.apply({ communication: [{
      id: "accept-live", inputId: "live", requestUpdates: [{
        id: "live-promise", expectedRevision: 0, scope: "Verify the additional requirement", disposition: "open",
      }],
    }] });
    const error = validateResult!(proposal);
    if (scope === "default") expect(error).toContain("live-promise remains open");
    else expect(error).toBeNull();
    expect(readConversationRequest(f.db, "sample", "discussion", "live-promise")?.status).toBe("open");
  }, undefined, undefined, { executor: "agent" });
  try {
    f.admit("ask");
    await f.run();
    if (scope === "default") {
      expect(f.store.readTask("work")?.status).toMatchObject({
        executionFailures: 1, summary: expect.stringContaining("live-promise remains open"),
      });
      expect(getAppInboxItem(f.db, "ask")?.status).not.toBe("done");
      expect(listAppConversationMessages(f.db, "sample", "discussion").filter(({ author }) => author.kind === "agent")).toEqual([]);
    } else {
      await f.inbox.host.refreshTaskResults("sample", "work");
      expect(getAppInboxItem(f.db, "ask")?.status).toBe("done");
      expect(listAppConversationMessages(f.db, "sample", "discussion").filter(({ author }) => author.kind === "agent")).toMatchObject([
        { text: "Finished", replyTo: "ask" },
      ]);
    }
    expect(getAppInboxItem(f.db, "live")?.status).not.toBe("done");
    await f.reopen();
    expect(readConversationRequest(f.db, "sample", "discussion", "live-promise")?.status).toBe("open");
    expect(getAppInboxItem(f.db, "live")?.status).not.toBe("done");
  } finally { await f.close(); }
});

test.each([false, true])("Conversation on a Git App uses its canonical workspace across restart (backend installed: %s)", async (withBackend) => {
  let calls = 0;
  const unexpectedWorktree = async (): Promise<never> => { throw new Error("Conversation must not allocate or inspect a worktree"); };
  const f = await fixture(async (attempt) => {
    calls++;
    expect(attempt.cwd).toBe(f.appDir);
    expect(readFileSync(join(attempt.cwd, "mounted-sibling", "context.txt"), "utf8")).toBe("Canonical workspace context");
    return { state: "converged", summary: "Answered with local context", response: "Context retained", facts: [] };
  }, "task", undefined, undefined, undefined, {
    workspace: { kind: "git", localPath: "." },
    ...(withBackend ? { workspaces: {
      admission: unexpectedWorktree, prepare: unexpectedWorktree,
      inspect: unexpectedWorktree, finalize: unexpectedWorktree,
    } } : {}),
  });
  try {
    mkdirSync(join(f.appDir, "mounted-sibling"));
    writeFileSync(join(f.appDir, "mounted-sibling", "context.txt"), "Canonical workspace context");
    const first = f.admit("first").item;
    await f.run(first.executionTaskId!);
    expect(getAppInboxItem(f.db, "first")?.status).toBe("done");
    await f.reopen();
    const second = f.admit("second", "message", "discussion", 2).item;
    await f.run(second.executionTaskId!);
    expect(getAppInboxItem(f.db, "second")?.status).toBe("done");
    expect(calls).toBe(2);
  } finally { await f.close(); }
});
