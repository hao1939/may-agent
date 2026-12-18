import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { HostCapacity } from "../../src/app/core/scheduling/host-capacity.js";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createAgentRun } from "@may-agent/sdk/runtime";
import { createTaskAgentRunner } from "../../src/app/adapters/executors/managed-agent.js";
import { EventBus } from "../../src/app/core/events/bus.js";
import { AppTaskResourceStore } from "../../src/app/core/state/app-task-resource-store.js";
import { admitTaskInput } from "../../src/app/core/state/inbox.js";
import { appTaskTestContext } from "../../src/app/core/tasks/app-task-test-support.js";
import {
  appTaskContext,
  claimObservedAppTask,
  completeAppTask,
  deferAppTask,
  observeAppTaskIntent,
  readAppTaskAdmissionOutcome,
} from "../../src/app/core/tasks/app-task-reconciler.js";
import { runTaskAgent, runTaskExecutorAttempt } from "../../src/app/core/tasks/attempt-execution.js";
import { closeDb, getDb } from "../../src/lib/db/connection.js";
import { SubagentManager } from "../../src/lib/manager.js";
import {
  markSessionActive,
  markSessionInactive,
  readSessionMessages,
  readSessionMeta,
  saveCompactedMessages,
  sessionJsonlPath,
} from "../../src/lib/persistence.js";
import { usageReply } from "./execution-usage.js";
import { fakeModel } from "./model.js";

const [root, key] = process.argv.slice(2);
const persistDir = join(root, "state");
const resourceStore = AppTaskResourceStore.fromDb(getDb(persistDir), "sample");
const descriptor = {
  id: "sample",
  agent: "owner",
  appDir: root,
  projectDir: root,
  resourceStore,
  reconciliationPaused: false,
  app: { id: "sample", version: 1 as const, inputSchema: Type.Object({}), agent: "owner", tasks: { maxConcurrent: 1 } },
};
const config =
  key === "A"
    ? appTaskTestContext({
        ...descriptor,
        maxConcurrent: 1,
        tree: { root_task_id: "root", groups: { root: { id: "root", parent_id: null } } },
      })
    : appTaskContext({ ...descriptor, maxConcurrent: 1 });
const claim = () => {
  const result = claimObservedAppTask(config, { taskId: "work", appAgent: "owner", handler: "agent:owner" });
  assert.equal(result.kind, "claimed");
  return result;
};
if (key === "A") {
  observeAppTaskIntent(config, {
    appAgent: "owner",
    intent: {
      id: "work",
      parentId: "root",
      agent: "owner",
      outcome: "Prepare report",
      acceptance: ["Preserve citations"],
    },
  });
  deferAppTask(config, claim(), {
    disposition: "waiting",
    continue: true,
    summary: "Approval pending",
    conditions: [
      { id: "approval", type: "approval.observed", subject: "report:v1", expected: true, owner: "human:reviewer" },
    ],
  });
}
for (const id of key === "A" ? ["A", "B"] : [key]) {
  admitTaskInput(config, {
    appId: "sample",
    attachment: { kind: "existing", taskId: "work" },
    idempotencyKey: id,
    inputContext: {
      id,
      source: { kind: "human", id: "requester" },
      input: { kind: "message", data: { message: `evidence-${id}` } },
    },
  });
}
const active = claim();
const previous = active.previousAttempt?.sessionId;
if (key === "H") {
  assert(previous);
  appendFileSync(sessionJsonlPath(persistDir, previous), '{"role":"user","content":"unexpected history"}\n');
}
if (key === "J") {
  assert(previous);
  saveCompactedMessages(persistDir, previous, [{ role: "user", content: "lossy summary", timestamp: 1 }]);
}
const requests: string[] = [];
const manager = new SubagentManager({
  projectRoot: root,
  persistDir,
  agentRunFactory: (config) =>
    createAgentRun({
      ...config,
      streamFn: (_model, context) => {
        requests.push(JSON.stringify(context.messages));
        const stream = createAssistantMessageEventStream();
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
                  output: {
                    state: "converged",
                    summary: "Answered current question",
                    facts: ["decision retained"],
                    inputKeys: key === "H" ? ["H", "B"] : [key],
                  },
                  summary: "Answered current question",
                },
              },
            ],
          }),
        });
        return stream;
      },
    }),
});
const definition = {
  name: "owner",
  description: "fixture",
  domain: "test",
  hostIdentity: "fixture-owner",
  projectId: "sample",
  appLocal: true,
  systemPrompt: `instructions-${key}`,
  tools: [],
  model: fakeModel(),
};
manager.register(definition);
const agents = createTaskAgentRunner(
  {
    manager,
    piConversation: {
      mode: key === "A" ? "start" : key === "E" ? "reset" : "resume",
      scope: key >= "G" ? "changed" : "original",
    },
  },
  new Map([["sample/owner", definition]]),
);
const execution = {
  opts: {
    agents,
    bus: new EventBus(),
    hostCapacity: new HostCapacity(1),
    projectRoot: root,
    projectsRoot: root,
    persistDir,
  },
  descriptor,
  claim: active,
  executionPaths: { appDir: root, projectDir: root, workspaceDir: root },
  childContext: { live: [], completed: [] },
  taskSnapshot: { live: [], truncated: false },
};
const execute = () =>
  runTaskExecutorAttempt({
    ...execution,
    execute: (attempt, taskEvents, acceptedLiveEventIds) =>
      runTaskAgent({ ...execution, attempt, taskEvents, acceptedLiveEventIds }),
  });
if (key === "E") {
  assert(previous);
  markSessionActive(persistDir, previous);
  try {
    await assert.rejects(execute, /cleanup is not confirmed/);
    assert.equal(requests.length, 0);
  } finally {
    markSessionInactive(persistDir, previous);
  }
}
const run = await execute();
assert.equal(run.handlerResult.state, "converged", run.handlerResult.summary);
assert.deepEqual(run.handlerResult.inputKeys, key === "H" ? ["H", "B"] : [key]);
assert.equal(requests.length, 1);
const text = requests[0]!;
assert(text.includes("Preserve citations") && text.includes("report:v1"));
assert(text.includes(`instructions-${key}`));
assert(!text.includes("unexpected history"));
assert.equal(text.split(`evidence-${key}`).length - 1, 1);
assert(text.includes("evidence-B"));
const restored = key === "C" || key === "D" || key === "F";
assert.equal(text.includes("Task wake update."), restored);
assert.equal(text.includes("Task decision brief (source data)"), !restored);
if (key === "C") {
  const packet = JSON.parse(JSON.parse(text).at(-1).content[0].text.split("\n").at(-1));
  assert.deepEqual(packet.previousAttempt.acceptedResult.inputKeys, ["A"]);
  assert.equal(packet.events.attemptInput.continuedInputs.length, 1);
  assert.equal(packet.events.attemptInput.itemsInCurrentUserMessage, 1);
}
assert.equal(text.includes("evidence-A"), key === "A" || key === "C" || key === "D");
assert.equal(text.includes("evidence-E"), key === "E" || key === "F");
assert(run.runId && run.runId !== previous);
const meta = readSessionMeta(persistDir, run.runId);
assert.equal(meta?.piHistory?.previous, restored ? previous : undefined);
if (key === "I") assert(!text.includes("finish-H"));
if (key === "J") assert(!text.includes("finish-I") && !text.includes("lossy summary"));
const stored = JSON.stringify(readSessionMessages(persistDir, run.runId));
assert(stored.includes(`finish-${key}`));
if (key !== "A") assert(!stored.includes("finish-A") && !stored.includes("evidence-A"));
if (key !== "A") {
  assert(!text.includes("instructions-A"));
  assert.deepEqual(active.continuedInputKeys, ["B"]);
}
// Negative control: the prior proposal covered B but the authoritative receipt did not.
const accepted = key === "H" ? { ...run.handlerResult, inputKeys: ["H"] } : run.handlerResult;
assert.equal(completeAppTask(config, active, accepted).status, "applied");
assert.equal(readAppTaskAdmissionOutcome(config, "work", key)?.attemptId, active.attemptId);
assert.equal(readAppTaskAdmissionOutcome(config, "work", "B"), null);
assert(resourceStore.readTask("work")?.status.conditionIds?.includes("approval"));
closeDb(persistDir);
console.log(`settled ${key}`);
