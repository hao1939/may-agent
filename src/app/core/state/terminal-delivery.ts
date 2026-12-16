import { isDeepStrictEqual } from "node:util";
import type { SqliteDb } from "../../../lib/db.js";
import type { AppTaskCancellation } from "../tasks/app-task-state.js";
import type { AppTaskContext } from "../tasks/app-task-store.js";
import { appEventInboxSubmission, getAppEventAdmissionPlan } from "./app-event-admission-store.js";
import { getAppInboxItem, type AppInboxItem } from "./app-inbox-store.js";

export type TerminalDelivery = {
  disposition: "terminal-non-delivery";
  requestId: string;
  appId: string;
  eventId: number;
  eventType: string;
  routeId: string;
  submissionKey: string;
  targetTaskId: string;
  closureKind: "closed" | "cancelled";
  closure: AppTaskCancellation;
  review: "unresolved" | "obsolete" | "continuing";
};

export function isAdmissionReview(db: SqliteDb, item: AppInboxItem): boolean {
  return !!item.originEventId && !!db.prepare(`SELECT 1 FROM events WHERE id = ?
    AND event_type = 'app.input.admission.failed' AND source = 'app-inbox'`).get(item.originEventId);
}

/** Called only inside authoritative admission, after identity replay and validation. */
export function retainTerminalDelivery(db: SqliteDb, item: AppInboxItem, closure: AppTaskCancellation, now: number) {
  const eventId = item.originEventId;
  if (!eventId || item.creator || item.targetTaskId || item.targetTaskGeneration !== undefined ||
      item.parentId || item.conversationId || item.topicId || !item.idempotencyKey) return false;
  const command = getAppEventAdmissionPlan(db, eventId)?.commands.find(c => c.appId === item.appId);
  if (command?.kind !== "inbox" || command.status === "superseded") return false;
  const expected = appEventInboxSubmission(eventId, command);
  if (expected.idempotencyKey !== item.idempotencyKey || !isDeepStrictEqual(expected.source, item.source) ||
      !isDeepStrictEqual(expected.input, item.input)) return false;
  const event = db.prepare("SELECT event_type FROM events WHERE id = ?").get(eventId);
  if (!event) throw new Error("Missing frozen subscription event");
  const receipt: TerminalDelivery = {
    disposition: "terminal-non-delivery", requestId: item.id, appId: item.appId, eventId,
    eventType: String(event.event_type), routeId: command.routeId, submissionKey: item.idempotencyKey,
    targetTaskId: closure.taskId, closureKind: closure.kind ?? "cancelled", closure, review: "unresolved",
  };
  const result = { summary: `Subscription ${command.routeId} not delivered: ${closure.taskId} ${receipt.closureKind}. Subject requires App review.`, result: receipt };
  const changed = db.prepare(`UPDATE app_inbox_items SET status = 'done', result = ?, handling = ?,
    completed_at = ?, changed_at = ?, updated_at = ?, lease_owner = NULL, lease_expires_at = NULL,
    available_at = NULL, review_at = ? WHERE id = ? AND status = 'pending' AND waiting_on_kind IS NULL
    AND execution_task_id IS NULL`).run(JSON.stringify(result), JSON.stringify({ phase: "undelivered" }),
    now, now, now, isAdmissionReview(db, item) ? null : now, item.id).changes;
  if (changed !== 1) throw new Error("Lost subscription receipt fence");
  return true;
}

export const DUE_DELIVERY_REVIEWS = `SELECT id FROM app_inbox_items INDEXED BY idx_app_inbox_undelivered_due
  WHERE json_extract(handling, '$.phase') = 'undelivered' AND review_at IS NOT NULL AND review_at <= ?`;

/** Notification is advisory. The receipt remains discoverable even without a viable review route. */
export function listDeliveryReviews(db: SqliteDb, appId: string, after = "", limit = 20) {
  return db.prepare(`SELECT id, result, input_kind FROM app_inbox_items WHERE app_id = ? AND id > ?
    AND json_extract(handling, '$.phase') = 'undelivered' AND json_extract(result, '$.result.review') != 'obsolete'
    ORDER BY id LIMIT ?`).all(appId, after, limit).map(row => {
    const { closure, ...receipt } = JSON.parse(String(row.result)).result as TerminalDelivery;
    return { ...receipt, inputKind: row.input_kind, generation: closure.generation, resourceVersion: closure.resourceVersion,
      reason: closure.reason.slice(0, 240) };
  });
}

/** Only a converged result of the responsible App agent can judge a retained subject.
 * An invalid assertion leaves the notice visible and cannot poison unrelated Task completion. */
export function applyDeliveryJudgment(config: AppTaskContext, attemptId: string, value: unknown) {
  if (!value || typeof value !== "object") return;
  const { requestId, eventId, decision, evidence, ownerTaskId } = value as Record<string, unknown>;
  if (typeof requestId !== "string" || typeof evidence !== "string" || !evidence.trim() ||
      (decision !== "obsolete" && decision !== "continuing")) return;
  const store = config.resourceStore;
  const item = getAppInboxItem(store.db, requestId);
  if (item?.appId !== store.appId || item.handling?.phase !== "undelivered" || item.originEventId !== eventId ||
      item.result?.result?.review === "obsolete") return;
  if (decision === "continuing" && (typeof ownerTaskId !== "string" || !store.readTask(ownerTaskId) ||
      store.isCancelled(ownerTaskId))) return;
  const judgment = { attemptId, evidence, ...(decision === "continuing" ? { ownerTaskId } : {}) };
  store.db.prepare(`UPDATE app_inbox_items SET result = json_set(result, '$.result.review', ?,
    '$.result.judgment', json(?)), review_at = NULL, changed_at = ?, updated_at = ? WHERE id = ?`)
    .run(decision, JSON.stringify(judgment), Date.now(), Date.now(), requestId);
}
