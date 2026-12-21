import { expect, test } from "bun:test";
import { mockModel } from "@may-agent/sdk/testing";
import { fakeModel } from "../../../test/fixtures/model.js";
import { appTaskRuntimeTestSuite } from "../../../test/fixtures/app-task-runtime.js";
import { SubagentManager } from "../../lib/manager.js";
import { getDb } from "../../lib/db/connection.js";
import { DbWriter } from "../../lib/db-writer.js";
import { createEventInterface } from "../core/events/interface.js";
import { AppTaskResourceStore } from "../core/state/app-task-resource-store.js";
import { installAppTaskRuntimes, wakeLoadedAppTasks } from "../core/tasks/app-task-runtime.js";
import { claimObservedAppTask, completeAppTask, failAppTaskAttempt, observeAppTaskIntent } from "../core/tasks/app-task-reconciler.js";
import { reviewModelStop } from "../core/tasks/model-review.js";
import { createModelReview } from "./model-review.js";

const { fixture, eventBus, options, definition, loadedTaskConfig, appTaskTestContext } = appTaskRuntimeTestSuite();

test.each(["allow", "decline", "self", "blocked"])("automatic model review: %s", async mode => {
  const f = fixture();
  const bus = eventBus();
  const base = options(f, bus);
  const db = getDb(base.persistDir);
  const config = loadedTaskConfig(f);
  const manager = new SubagentManager({ persistDir: base.persistDir, projectRoot: f.root, bus });
  const writer = new DbWriter(base.persistDir);
  bus.setPersistenceSubscriber(writer.handler);
  bus.setDeliveryRecorder(writer.recordDelivery);
  bus.subscribeDurableRoute(event => event.type === "conversation.message.created"
    ? { accepted: true, by: "human-conversation", route: "direct" } : undefined, { label: "conversation" });
  const events = createEventInterface({ bus, db, hasApp: id => id === "deputy", validateAppInput() {} });
  appTaskTestContext({ appDir: f.appDir, agent: "lead", appId: "deputy",
    resourceStore: AppTaskResourceStore.fromDb(db, "deputy"), tree: { root_task_id: "root" } });
  let decisions = 0;
  manager.register({ name: "lead", appLocal: true, projectId: "deputy", projectRoot: f.root,
    domain: "test", description: "Budget review", tools: [],
    model: Object.assign(mockModel(() => {
      decisions++;
      return { finish: { status: mode === "blocked" ? "blocked" : "done", summary: "Reviewed",
        output: { allowed: mode === "allow", reason: "Checked previous effects" } } };
    }), fakeModel()) });
  const modelReview = createModelReview(manager, mode === "self" ? "sample/sample-owner" : "deputy/lead",
    { appId: "deputy", conversationId: "human" }, message => events.publish(message, { source: "task-model-review" }));
  let attempts = 0;
  await installAppTaskRuntimes({
    ...base, modelReview, appRegistrySnapshot: { id: "fixture", generation: 1, entries: [{ appDir: f.appDir, definition: definition() }] },
    executeAttempt: async ({ taskId }) => {
      const claim = claimObservedAppTask(config, { appAgent: "sample-owner", taskId, handler: "auto" });
      if (claim.kind !== "claimed") return [];
      attempts++;
      if (attempts === 1) {
        db.exec("UPDATE app_tasks SET model_calls=1200 WHERE app_id='sample'");
        failAppTaskAttempt(config, claim, "Limit reached", { reason: "ModelCallLimitExceeded" });
      } else {
        expect(config.resourceStore.reserveModelCall(taskId, claim.generation, claim.attemptId, 1200)).toBe(true);
        completeAppTask(config, claim, { summary: "Verified original", facts: ["Measured"] });
      }
      return [];
    },
  });
  observeAppTaskIntent(config, { appAgent: "sample-owner", intent: {
    id: "work", parentId: "operations", outcome: "Check sample", acceptance: ["Measured"] } });
  wakeLoadedAppTasks({ bus, appId: "sample", taskIds: ["work"] });
  const status = () => config.resourceStore.readTask("work")!.status;
  for (let n = 0; n < 200 && !status().modelReview?.notified && status().phase !== "converged"; n++) {
    await Bun.sleep(10);
  }
  expect(status().phase).toBe(mode === "allow" ? "converged" : "attention");
  expect(attempts).toBe(mode === "allow" ? 2 : 1);
  await reviewModelStop(config, "work", modelReview);
  expect(decisions).toBe(mode === "self" ? 0 : 1);
  const messages = db.prepare(`SELECT json_extract(data,'$.text') AS text FROM events
    WHERE event_type='conversation.message.created' AND json_extract(data,'$.conversationId')='human'`).all();
  expect(messages).toHaveLength(mode === "allow" ? 0 : 1);
  if (mode !== "allow") {
    expect(status().modelReview?.notified).toBe(true);
    expect(messages[0]).toMatchObject({ text: expect.stringContaining("Paused at the model call limit") });
  }
});
