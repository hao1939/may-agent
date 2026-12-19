import assert from "node:assert/strict";
import { appendFileSync, truncateSync } from "node:fs";
import { Type } from "typebox";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createAgentRun } from "@may-agent/sdk/runtime";
import type { AppTaskPolicy } from "@may-agent/sdk/app";
import { createTaskAgentRunner } from "../../src/app/adapters/executors/managed-agent.js";
import { EventBus } from "../../src/app/core/events/bus.js";
import { HostCapacity } from "../../src/app/core/scheduling/host-capacity.js";
import { AppTaskResourceStore } from "../../src/app/core/state/app-task-resource-store.js";
import { admitTaskInput } from "../../src/app/core/state/inbox.js";
import { appTaskTestContext, makeTaskRetryDue } from "../../src/app/core/tasks/app-task-test-support.js";
import {
  appTaskContext,
  claimObservedAppTask,
  completeAppTask,
  failAppTaskAttempt,
  observeAppTaskIntent,
  readAppTaskAdmissionOutcome,
  recordAppTaskTrigger,
} from "../../src/app/core/tasks/app-task-reconciler.js";
import { runTaskAgent, runTaskExecutorAttempt } from "../../src/app/core/tasks/attempt-execution.js";
import { closeDb, getDb } from "../../src/lib/db/connection.js";
import { SubagentManager } from "../../src/lib/manager.js";
import {
  executionTranscript,
  markSessionActive,
  markSessionInactive,
  readSessionMeta,
} from "../../src/lib/persistence.js";
import { usageReply } from "./execution-usage.js";
import { fakeModel } from "./model.js";

const [root, key] = process.argv.slice(2);
const control = process.env.PI_WAKE_CONTROL;
const freshControl = control === "fresh";
const resourceStore = AppTaskResourceStore.fromDb(getDb(root), "sample");
const tasks: AppTaskPolicy = {
  maxConcurrent: 1,
  piSession: {
    scope: key >= "G" ? "other" : "scope",
    retention: "session",
    choose: control === "default" ? undefined : ({ task, previousAttempt }) => {
      assert.equal(task.id, "work");
      if (freshControl) return undefined;
      // Ad-hoc installed policy: reset only the third wake when requested.
      if (control === "reset-third" && key === "D")
        return "reset";
      return previousAttempt?.acceptedResult?.result?.nextSession === "reset" ? "reset" : "resume";
    },
  },
};
const descriptor = {
  id: "sample",
  agent: "owner",
  appDir: root,
  projectDir: root,
  resourceStore,
  reconciliationPaused: false,
  app: { id: "sample", version: 1 as const, inputSchema: Type.Object({}), agent: "owner", tasks },
};
const config =
  key === "A"
    ? appTaskTestContext({
        ...descriptor,
        maxConcurrent: 1,
        tree: { root_task_id: "root", groups: { root: { id: "root", parent_id: null } } },
      })
    : appTaskContext({ ...descriptor, maxConcurrent: 1 });
if (key === "A")
  observeAppTaskIntent(config, {
    appAgent: "owner",
    intent: { id: "work", parentId: "root", agent: "owner", outcome: "Review", acceptance: ["Keep citations"] },
  });
if (key === "D") {
  recordAppTaskTrigger(config, "work", { type: "sample.observed", eventId: 71, data: { text: "note-D" } });
} else {
  for (const id of key === "A" ? ["A", "B"] : [key])
    admitTaskInput(config, {
      appId: "sample",
      attachment: { kind: "existing", taskId: "work" },
      idempotencyKey: id,
      inputContext: {
        id,
        source: { kind: "human", id: "requester" },
        input: { kind: "message", data: { message: `note-${id}` } },
      },
    });
}
const claim = () => {
  const c = claimObservedAppTask(config, { taskId: "work", appAgent: "owner", handler: "agent:owner" });
  assert.equal(c.kind, "claimed");
  return c;
};
const requests: string[] = [];
class FixtureManager extends SubagentManager {
  override async callAgentDefinition(...args: Parameters<SubagentManager["callAgentDefinition"]>) {
    const result = await super.callAgentDefinition(...args);
    if (key === "F") {
      assert.deepEqual(result.messages, this.result(result.sessionId).messages);
      assert.deepEqual(result.messages.map(message => message.role), ["user", "assistant", "toolResult"]);
      assert(!JSON.stringify(result.messages).includes("inherited-evidence"));
    }
    return result;
  }
}
const manager = new FixtureManager({
  persistDir: root,
  projectRoot: root,
  agentRunFactory: (options) =>
    createAgentRun({
      ...options,
      streamFn: (_model, context) => {
        requests.push(JSON.stringify(context.messages));
        const stream = createAssistantMessageEventStream();
        if (key === "E" && requests.length === 1) {
          stream.push({ type: "done", reason: "toolUse", message: usageReply({
            stopReason: "toolUse", content: [{ type: "toolCall", name: "inspect", id: "inspect-E", arguments: {} }],
          }) });
          return stream;
        }
        stream.push({
          type: "done",
          reason: "toolUse",
          message: usageReply({
            stopReason: "toolUse",
            content: [
              {
                type: "toolCall",
                name: "finish",
                id: `finish-${key}`,
                arguments: {
                  status: "done",
                  summary: `answer-${key}`,
                  facts: ["checked"],
                  ...(key === "D2" ? { result: { nextSession: "reset" } } : {}),
                  ...(key === "A" ? { inputKeys: ["A"] } : key === "H" ? { inputKeys: [] } : {}),
                },
              },
            ],
          }),
        });
        return stream;
      },
    }),
});
const owner = {
  name: "owner",
  description: "fixture",
  domain: "test",
  hostIdentity: "owner",
  projectId: "sample",
  appLocal: true,
  systemPrompt: `current-${key}`,
  tools: [{
    name: "inspect", label: "inspect", description: "Fixture evidence", parameters: Type.Object({}),
    execute: async () => ({
      content: [{ type: "text" as const, text: "inherited-evidence ".repeat(300) }], details: {},
    }),
  }],
  model: { ...fakeModel(), contextWindow: key === "F" ? 1024 : 400000 },
  compaction: true,
};
manager.register(owner);
const run = (active: ReturnType<typeof claim>, mode?: "resume" | "reset") => {
  const agents = createTaskAgentRunner(
    { manager },
    new Map([["sample/owner", owner]]),
  );
  const execution = {
    opts: {
      agents,
      bus: new EventBus(),
      hostCapacity: new HostCapacity(1),
      projectRoot: root,
      projectsRoot: root,
      persistDir: root,
    },
    descriptor: mode ? { ...descriptor, app: { ...descriptor.app,
      tasks: { ...tasks, piSession: { ...tasks.piSession!, choose: () => mode } },
    } } : descriptor,
    claim: active,
    executionPaths: { appDir: root, projectDir: root, workspaceDir: root },
    childContext: { live: [], completed: [] },
    taskSnapshot: { live: [], truncated: false },
  };
  return runTaskExecutorAttempt({
    ...execution,
    execute: (attempt, taskEvents, acceptedLiveEventIds) =>
      runTaskAgent({ ...execution, attempt, taskEvents, acceptedLiveEventIds }),
  });
};
let active = claim();
const previous = active.previousAttempt?.sessionId;
if (key === "L") {
  assert(previous);
  truncateSync(executionTranscript(root, previous)!.path, 1);
  assert.equal(executionTranscript(root, previous), undefined);
}
if (key === "J") {
  assert(previous);
  appendFileSync(executionTranscript(root, previous)!.path, "uncommitted tail\n");
}
if (key === "K") {
  assert(previous);
  markSessionActive(root, previous);
  try {
    for (const mode of ["reset", "resume"] as const) {
      await assert.rejects(run(active, mode), /cleanup is not confirmed/);
      assert.equal(requests.length, 0);
      assert.equal(failAppTaskAttempt(config, active, "cleanup pending").status, "retrying");
      makeTaskRetryDue(resourceStore, "work");
      active = claim();
    }
  } finally {
    markSessionInactive(root, previous);
  }
}
if (key === "E") assert.equal(active.previousAttempt?.acceptedResult?.result?.nextSession, "reset");
const result = await run(active);
assert.equal(result.handlerResult.state, "converged", result.handlerResult.summary);
assert(result.runId && result.runId !== previous);
assert.equal(requests.length, key === "E" ? 2 : 1);
const text = requests[0]!;
if (key === "F") assert(text.includes("[compacted tool output]"));
assert(text.includes("Keep citations") && text.includes(`current-${key}`));
assert(!text.includes("uncommitted tail"));
assert.equal(text.split(`note-${key}`).length - 1, 1);
if (key === "C") {
  assert(text.includes("note-B"));
  assert.deepEqual(active.continuedInputKeys, ["B"]);
  assert.deepEqual(active.previousAttempt?.acceptedResult?.inputKeys, ["A"]);
}
if (key !== "A") assert(!text.includes("current-A"));
const expectsInheritedA =
  !freshControl &&
  !(control === "reset-third" && key === "D") &&
  ["C", "D", "D2"].includes(key);
assert.equal(text.includes("note-A"), key === "A" || expectsInheritedA);
if (key === "D2") assert.deepEqual(active.previousAttempt?.acceptedResult?.inputKeys, []);
const piId = readSessionMeta(root, result.runId)?.piSessionId;
// Every execution has a Pi session ID, including fresh B1.
// Only compatible continuation reuses the previous Pi session.
assert(piId);
assert.equal(
  piId === readSessionMeta(root, previous ?? "absent")?.piSessionId,
  !freshControl &&
    !(control === "reset-third" && key === "D") &&
    ["C", "D", "D2", "F", "H"].includes(key),
);
assert.equal(
  completeAppTask(config, active, key === "H" ? { ...result.handlerResult, inputKeys: ["H"] } : result.handlerResult)
    .status,
  "applied",
);
if (key === "A") assert.equal(readAppTaskAdmissionOutcome(config, "work", "B"), null);
if (key === "C") assert.equal(readAppTaskAdmissionOutcome(config, "work", "B")?.attemptId, active.attemptId);
if (key !== "D") assert.equal(readAppTaskAdmissionOutcome(config, "work", key)?.attemptId, active.attemptId);
closeDb(root);
console.log(JSON.stringify({
  id: result.runId,
  piId,
  summary: result.handlerResult.summary,
  freshControl,
}));
