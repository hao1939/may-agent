import { writeFileSync } from "node:fs";
import { stateTransaction } from "../../src/lib/db/transaction.js";
import type { AppTaskAttachment } from "@may-agent/sdk/app";
import { openDatabase } from "../../src/lib/db.js";
import { AppTaskResourceStore } from "../../src/app/core/state/app-task-resource-store.js";
import {
  appTaskContext,
  cancelAppTask,
  claimObservedAppTask,
  completeAppTask,
  failAppTaskAttempt,
} from "../../src/app/core/tasks/app-task-reconciler.js";
import { getAppInboxItem } from "../../src/app/core/state/app-inbox-store.js";
import { admitTaskInput } from "../../src/app/core/state/inbox.js";

export const testAttachment = (taskId = "work/one"): AppTaskAttachment => ({
  kind: "desired",
  intent: { id: taskId, parentId: "project", outcome: "Finish the example", acceptance: ["Verified"] },
});

export function openState(path: string, appId = "example") {
  const db = openDatabase(path);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  const store = AppTaskResourceStore.activeFromDb(db, appId);
  if (!store) throw new Error("Fixture requires initialized state");
  return appTaskContext({
    appDir: "unused",
    projectDir: "unused",
    agent: "example-owner",
    maxConcurrent: 1,
    resourceStore: store,
  });
}

export function finishTask(config: ReturnType<typeof openState>, taskId = "work/one") {
  const claim = claimObservedAppTask(config, { taskId, appAgent: "example-owner", handler: "agent:example-owner" });
  if (claim.kind !== "claimed") throw new Error(`Expected Task claim, got ${claim.kind}`);
  const result = completeAppTask(config, claim, { summary: "Verified", facts: ["fixture:checked"] });
  if (result.status !== "applied") throw new Error(`Unexpected result: ${result.status}`);
}

export function failTask(config: ReturnType<typeof openState>, taskId = "work/one") {
  const claim = claimObservedAppTask(config, { taskId, appAgent: "example-owner", handler: "agent:example-owner" });
  if (claim.kind !== "claimed") throw new Error(`Expected Task claim, got ${claim.kind}`);
  return failAppTaskAttempt(config, claim, "Fixture execution failure");
}

if (import.meta.main) {
  const [path, action, taskId = "work/one"] = process.argv.slice(2);
  const config = openState(path!);
  const db = config.resourceStore.db;
  try {
    if (action?.startsWith("subscription-")) {
      if (action.startsWith("subscription-race")) {
        db.exec("PRAGMA busy_timeout = 0");
        try {
          db.exec("BEGIN IMMEDIATE");
          throw new Error("Expected a competing writer");
        } catch (error) {
          if (!String(error).includes("locked")) throw error;
          writeFileSync(`${path}.contended`, "locked");
        }
        db.exec("PRAGMA busy_timeout = 5000");
      }
      stateTransaction(db, () => {
        if (action === "subscription-race-cancel") {
          const task = config.resourceStore.readTask(taskId)!;
          cancelAppTask(config, { appId: "example", taskId, expectedGeneration: task.metadata.generation,
            expectedResourceVersion: task.metadata.resourceVersion, reason: "withdraw" });
          return;
        }
        const item = getAppInboxItem(db, "subscription")!;
        const result = admitTaskInput(config, { appId: item.appId, attachment: { kind: "existing", taskId },
          inboxInputId: item.id, inputContext: { id: item.id, source: item.source, input: item.input },
          idempotencyKey: `task:${item.id}`, publish() { throw new Error("Unexpected Task journal"); } });
        if (result.kind !== "undelivered") throw new Error("Expected terminal receipt");
        if (action === "subscription-before") process.kill(process.pid, "SIGKILL");
      });
      if (action === "subscription-after") process.kill(process.pid, "SIGKILL");
    } else if (action === "complete") finishTask(config, taskId);
    else if (action === "expect-backoff") {
      const task = config.resourceStore.readTask(taskId)!;
      const claim = claimObservedAppTask(config, { taskId, appAgent: "example-owner", handler: "agent:example-owner" });
      if (
        claim.kind !== "waiting" ||
        claim.retryAt !== task.status.executionRetryAt ||
        (task.status.executionFailures ?? 0) !== 2 ||
        config.resourceStore.isCancelled(taskId)
      )
        throw new Error("Fresh process did not preserve the continuing Task's retry deadline");
    } else {
      const item = getAppInboxItem(db, "request-one");
      if (!item) throw new Error("Input is unavailable");
      if (action === "crash-admission-existing" || action === "crash-admission-desired") {
        const kind = action === "crash-admission-existing" ? "existing" : "desired";
        // Released Hosts committed admission before the request wait/Topic link.
        admitTaskInput(config, {
          appId: "example",
          attachment: kind === "existing" ? { kind, taskId } : testAttachment(taskId),
          idempotencyKey: `task:${item.id}:${kind}:${taskId}`,
          inputContext: { id: item.id, source: item.source, input: item.input },
        });
        process.kill(process.pid, "SIGKILL");
      }
      if (action === "crash-before") {
        const run = db.run.bind(db);
        db.run = (sql, params) => {
          if (sql.includes("INSERT OR IGNORE INTO conversation_topic_tasks")) process.kill(process.pid, "SIGKILL");
          return run(sql, params);
        };
      }
      admitTaskInput(config, {
        appId: "example",
        attachment: testAttachment(taskId),
        idempotencyKey: "task:request-one",
        inputContext: { id: item.id, source: item.source, input: item.input },
        inboxInputId: item.id,
      });
      if (action === "crash-after") process.kill(process.pid, "SIGKILL");
    }
  } finally {
    db.close();
  }
}
