import { retainTerminalDelivery } from "./terminal-delivery.js";
import { normalizeTaskAgent } from "../../app-agent-selection.js";
import { isDeepStrictEqual } from "node:util";
import type { AppInputContext, AppResult, AppTaskAttachment, ResourceCreator } from "@may-agent/sdk/app";
import type { SqliteDb } from "../../../lib/db.js";
import { stateTransaction } from "../../../lib/db/transaction.js";
import {
  validateIntent,
  observeAppTaskIntent,
  readAppTaskIntent,
  type AppTaskObservationResult,
} from "../tasks/app-task-reconciler.js";
import type { AppTaskContext } from "../tasks/app-task-store.js";
import { getAppInboxItem, type AppInboxItem } from "./app-inbox-store.js";
import { linkConversationRequestTask } from "./conversation-requests.js";
import { linkConversationTopicTask } from "./conversations.js";
import { assertResourceCreator } from "./resource-creator.js";
import { AppTaskAdmissionError } from "./task-admission-error.js";

export class AppTaskRevisionAdmissionError extends AppTaskAdmissionError {
  readonly name = "AppTaskRevisionAdmissionError";
}

export function isAppTaskRevisionAdmissionError(error: unknown): error is AppTaskRevisionAdmissionError {
  return error instanceof AppTaskRevisionAdmissionError;
}

export type TaskInputAdmission = {
  appId: string;
  attachment: AppTaskAttachment;
  idempotencyKey: string;
  /** Trusted composition's journal receipt, committed atomically with admission. */
  inputEventId?: number;
  publish?: (event: ReturnType<typeof taskInputRequestEvent>) => number;
  inputContext: Readonly<AppInputContext>;
  authorize?: () => void;
  /** Supplied by trusted composition, never by App input or a model payload. */
  creator?: ResourceCreator;
  /** Trusted creator revision maps App input and preserves unfinished caller links in the same transaction. */
  creatorRevision?: true;
  inboxInputId?: string;
  now?: number;
  topicId?: string;
  requestLink?: Omit<Parameters<typeof linkConversationRequestTask>[1], "taskRef">;
};

type AdmissionResult = AppTaskObservationResult | { kind: "undelivered"; taskId: string; generation: number };

/** Persist resolved Task input and Conversation links. No App mapping, execution or notification calls. */
export function admitTaskInput(config: AppTaskContext, input: TaskInputAdmission): AdmissionResult {
  return stateTransaction(config.resourceStore.db, () => {
    input.authorize?.();
    const taskId = input.attachment.kind === "existing" ? input.attachment.taskId : input.attachment.intent.id;
    if (taskId !== taskId.trim()) throw new AppTaskAdmissionError("Task id must not have surrounding whitespace");
    const db = config.resourceStore.db;
    const item = input.inboxInputId ? getAppInboxItem(db, input.inboxInputId) : null;
    if (input.inboxInputId) {
      if (
        !item ||
        item.id !== input.inputContext.id ||
        item.appId !== input.appId ||
        !isDeepStrictEqual(item.input, input.inputContext.input) ||
        !isDeepStrictEqual(item.source, input.inputContext.source)
      )
        throw new Error("Task admission does not match its saved input");
      if (input.idempotencyKey !== `task:${item.id}`)
        throw new Error("Task admission identity must belong to its input");
      if (item.handling?.phase === "undelivered" && item.status === "done") {
        const saved = item.result?.result;
        if (!saved || input.appId !== config.resourceStore.appId || saved.disposition !== "terminal-non-delivery")
          throw new Error("Missing terminal delivery evidence");
        return { kind: "undelivered", taskId: String(saved.targetTaskId),
          generation: (saved.closure as { generation: number }).generation };
      }
      if (item.targetTaskGeneration !== undefined && input.attachment.kind !== "existing")
        throw new AppTaskAdmissionError("Generation-fenced input must attach to its exact existing Task");
      if (item.waitingOn?.kind === "task") {
        const task = config.resourceStore.readTask(item.waitingOn.id);
        if (!task) throw new Error(`Attached Task ${item.waitingOn.id} is missing`);
        if (taskId !== item.waitingOn.id) throw new Error("Cannot remap an admitted input to different work");
        return admitAuthorizedTaskInput(config, {
          ...input,
          idempotencyKey: item.taskAdmissionKey ?? input.idempotencyKey,
        });
      }
      if (
        item.status === "done" ||
        item.executionTaskId ||
        (item.lease && item.lease.expiresAt > (input.now ?? Date.now()))
      )
        throw new Error("Input is already owned or completed");
      if (item.targetTaskId && item.targetTaskId !== taskId) throw new Error("Cannot replace an exact Task target");
    }
    // A released Host could commit the Task before saving its input link.
    // Reuse that exact admission during the offline upgrade/restart boundary.
    if (item) {
      const keys = [input.idempotencyKey, `task:${item.id}:desired:${taskId}`, `task:${item.id}:existing:${taskId}`];
      const admissions = config.resourceStore.readTaskContext({ taskIds: [], admissionIds: keys }).appTaskAdmissions;
      input = { ...input, idempotencyKey: keys.find((key) => admissions?.[key]) ?? input.idempotencyKey };
      const target = config.resourceStore.readTask(taskId);
      if (!admissions?.[input.idempotencyKey] && item.originEventId &&
        item.originEventId <= (target?.metadata.reopenedAfterEventId ?? 0)) {
        throw new AppTaskAdmissionError("This input predates Task reopening; submit fresh input for the new generation");
      }
    }
    const observation = admitAuthorizedTaskInput(config, input);
    if (observation.kind === "undelivered") return observation;
    if (item) linkTaskInput(db, item.id, observation.taskId, input.idempotencyKey, input.now);
    const topicId = item?.topicId ?? input.topicId;
    if (topicId) linkConversationTopicTask(db, topicId, input.appId, observation.taskId);
    if (input.requestLink)
      linkConversationRequestTask(config.resourceStore.db, {
        ...input.requestLink,
        taskRef: { appId: input.appId, taskId: observation.taskId },
      });
    return observation;
  });
}

function admitAuthorizedTaskInput(config: AppTaskContext, input: TaskInputAdmission): AdmissionResult {
  if (input.appId !== config.resourceStore.appId) throw new Error("Task input belongs to another App");
  const idempotencyKey = input.idempotencyKey.trim();
  if (!idempotencyKey) throw new Error("App task idempotency key must be non-empty");
  // Resolve shared work inside the admission transaction, then reuse attach-only
  // admission (including its identity replay) rather than comparing resolver intent.
  if (input.attachment.kind === "create-if-absent" && config.resourceStore.readTask(input.attachment.intent.id)) {
    input = { ...input, attachment: { kind: "existing", taskId: input.attachment.intent.id } };
  }
  let intent;
  if (input.attachment.kind === "existing") {
    const taskId = input.attachment.taskId.trim();
    if (!taskId) throw new Error("Existing task id must be non-empty");
    const admission = config.resourceStore.readTaskContext({ taskIds: [], admissionIds: [idempotencyKey] })
      .appTaskAdmissions?.[idempotencyKey];
    if (admission) {
      if (admission.taskId !== taskId) throw new Error("Task input identity was reused for different work");
      if (!config.resourceStore.readTask(taskId)) {
        throw new Error(`Admitted Task ${taskId} is missing`);
      }
      return { kind: "observed", taskId, generation: admission.taskGeneration, changed: false };
    }
    // Read the trusted envelope inside the attachment transaction. Domain
    // context is informational and cannot supply or override this fence.
    const expectedGeneration = input.inboxInputId
      ? getAppInboxItem(config.resourceStore.db, input.inboxInputId)?.targetTaskGeneration
      : undefined;
    const current = config.resourceStore.readTask(taskId);
    if (expectedGeneration !== undefined && current && current.metadata.generation !== expectedGeneration) {
      throw new AppTaskAdmissionError(
        `Task requirements changed; expected generation ${expectedGeneration}, current generation ${current.metadata.generation}. Read the current Task before sending new input`,
      );
    }
    intent = readAppTaskIntent(config, taskId);
    if (!intent) throw new AppTaskAdmissionError(`Task ${taskId} does not exist in App ${input.appId}`);
  } else {
    intent = input.attachment.intent;
    const expectedGeneration = input.attachment.kind === "desired" ? input.attachment.expectedGeneration : undefined;
    if (expectedGeneration !== undefined) {
      if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1) {
        throw new AppTaskRevisionAdmissionError("Task revision expectedGeneration must be a positive integer");
      }
      if (
        input.creator?.appId !== input.appId ||
        input.creator.taskId !== undefined ||
        input.creatorRevision !== true
      ) {
        throw new AppTaskRevisionAdmissionError("Task revision requires trusted App-only creator authority");
      }
      const current = config.resourceStore.readTask(intent.id);
      if (!current) {
        throw new AppTaskRevisionAdmissionError(`Task ${intent.id} does not exist in App ${input.appId}`);
      }
      if (config.resourceStore.isCancelled(intent.id)) {
        throw new AppTaskRevisionAdmissionError(`Cannot revise closed Task ${intent.id}`);
      }
      try {
        assertResourceCreator(current.metadata.creator, { appId: input.appId });
      } catch {
        throw new AppTaskRevisionAdmissionError("Only the exact App-only creator may revise this Task");
      }
      const priorAdmission = input.inboxInputId
        ? config.resourceStore.readTaskContext({ taskIds: [], admissionIds: [idempotencyKey] }).appTaskAdmissions?.[
            idempotencyKey
          ]
        : undefined;
      if (priorAdmission && priorAdmission.taskId !== intent.id) {
        throw new AppTaskRevisionAdmissionError("Task revision input identity was reused for a different Task");
      }
      if (!priorAdmission && current.metadata.generation !== expectedGeneration) {
        throw new AppTaskRevisionAdmissionError(
          `Task requirements changed; expected generation ${expectedGeneration}, current generation ${current.metadata.generation}. Read the current Task before revising it`,
        );
      }
      // Requirement revisions retain containment. The App selects the exact
      // existing ID; it cannot silently move that Task under another parent.
      intent = { ...intent, parentId: current.spec.parentId };
    }
  }
  const prior = config.resourceStore.readTaskContext({ taskIds: [], admissionIds: [idempotencyKey] })
    .appTaskAdmissions?.[idempotencyKey];
  if (!prior && input.inboxInputId && !input.creatorRevision) {
    const closure = config.resourceStore.readCancellation(intent.id);
    if (closure) {
      validateIntent(normalizeTaskAgent(intent));
      const item = getAppInboxItem(config.resourceStore.db, input.inboxInputId)!;
      if (retainTerminalDelivery(config.resourceStore.db, item, closure, input.now ?? Date.now()))
        return { kind: "undelivered", taskId: intent.id, generation: closure.generation };
    }
  }
  const event = taskInputRequestEvent({ ...input, taskId: intent.id, agent: config.agent });
  const eventId = input.inputEventId ?? (prior ? undefined : input.publish?.(event));
  return observeAppTaskIntent(config, {
    intent,
    creator: input.creator,
    creatorRevision: input.creatorRevision,
    appAgent: config.agent,
    admissionKey: idempotencyKey,
    trigger: {
      ...event,
      ...(eventId !== undefined ? { eventId } : {}),
    },
  });
}

/** Pure canonical request shared by atomic admission and its journal publication. */
export function taskInputRequestEvent(input: {
  appId: string;
  taskId: string;
  agent: string;
  idempotencyKey: string;
  inputContext: Readonly<AppInputContext>;
}) {
  const idempotencyKey = input.idempotencyKey.trim();
  const data = input.inputContext.input.data;
  const context =
    data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>).context : undefined;
  const displayed =
    context && typeof context === "object" && !Array.isArray(context)
      ? (context as Record<string, unknown>).displayedHumanCondition
      : undefined;
  const displayedHumanCondition =
    displayed && typeof displayed === "object" && !Array.isArray(displayed)
      ? (displayed as Record<string, unknown>)
      : undefined;
  const correlatedHumanCondition =
    input.inputContext.source.kind === "human" &&
    typeof displayedHumanCondition?.conditionId === "string" &&
    Number.isSafeInteger(displayedHumanCondition.conditionGeneration) &&
    Number.isSafeInteger(displayedHumanCondition.taskGeneration)
      ? {
          conditionId: displayedHumanCondition.conditionId,
          conditionGeneration: displayedHumanCondition.conditionGeneration,
          taskGeneration: displayedHumanCondition.taskGeneration,
        }
      : {};
  return {
    type: "app.task.requested",
    source:
      input.inputContext.source.kind === "human" || input.inputContext.humanRequested === true
        ? "human"
        : `app-inbox:${input.appId}`,
    owner: `agent:${input.agent}`,
    target: { project: input.appId, taskId: input.taskId },
    idempotencyKey,
    data: {
      project: input.appId,
      taskId: input.taskId,
      appId: input.appId,
      idempotencyKey,
      request: input.inputContext,
      ...correlatedHumanCondition,
    },
  };
}

/** Called inside Task admission's transaction; this row is correlation, never an execution owner. */
export function linkTaskInput(
  db: SqliteDb,
  inputId: string,
  taskId: string,
  admissionKey: string,
  now = Date.now(),
): void {
  const updated = db
    .prepare(
      `UPDATE app_inbox_items SET status = 'handling',
    waiting_on_kind = 'task', waiting_on_id = ?, task_admission_key = ?,
    handling = CASE WHEN json_extract(handling, '$.phase') = 'deferred' THEN NULL ELSE handling END,
    available_at = NULL, review_at = NULL, lease_owner = NULL, lease_expires_at = NULL,
    changed_at = ?, updated_at = ? WHERE id = ? AND status != 'done' AND execution_task_id IS NULL`,
    )
    .run(taskId, admissionKey, now, now, inputId);
  if (updated.changes !== 1) throw new Error("Task input is unavailable");
}

/** Finish a deterministic rejection without claiming that the requested work was fulfilled. */
export function rejectTaskInput(
  db: SqliteDb,
  item: AppInboxItem,
  error: Error,
  now: number,
): AppResult | null {
  const revision = isAppTaskRevisionAdmissionError(error);
  const summary = `${revision ? "Task revision was not applied" : "Task input was not admitted"}: ${error.message}`;
  const result: AppResult = {
    summary,
    response: revision
      ? `${summary}. Read the current Task and submit a new revision with its current expectedGeneration.`
      : item.targetTaskId
        ? `${summary}. Read the current Task and correct the target. If the user explicitly requested reopening, use task.reopen with the current generation, resource version and new App input.`
        : `${summary}. Read the App input contract and submit a corrected request. The original requirement remains unresolved.`,
    result: { disposition: "admission-rejected", appId: item.appId, requestId: item.id },
  };
  // A final rejection is new feedback even if a retryable failure with the same
  // text was reported earlier. Clear its marker in the terminal transition.
  const changed = db
    .prepare(
      `UPDATE app_inbox_items SET status = 'done', handling = ?, result = ?, completed_at = ?,
      recovery_json = json_remove(recovery_json, '$."input-admission".reportedAt'),
      available_at = NULL, review_at = NULL, lease_owner = NULL, lease_expires_at = NULL,
      changed_at = ?, updated_at = ?
    WHERE id = ? AND status = 'pending' AND execution_task_id IS NULL AND waiting_on_kind IS NULL`,
    )
    .run(
      JSON.stringify({ phase: "failed", reason: error.message }),
      JSON.stringify(result),
      now,
      now,
      now,
      item.id,
    ).changes;
  return changed === 1 ? result : null;
}

/** A compare-and-set projection of an exact Task answer, not another attempt. */
export function completeTaskInput(db: SqliteDb, item: AppInboxItem, result: AppResult, now: number): boolean {
  if (item.waitingOn?.kind !== "task") return false;
  return (
    db
      .prepare(
        `UPDATE app_inbox_items SET status = 'done', result = ?, completed_at = ?,
      available_at = NULL, review_at = NULL, changed_at = ?, updated_at = ?
    WHERE id = ? AND status = 'handling' AND lease_owner IS NULL
      AND waiting_on_kind = 'task' AND waiting_on_id = ? AND task_admission_key IS ?`,
      )
      .run(JSON.stringify(result), now, now, now, item.id, item.waitingOn.id, item.taskAdmissionKey ?? null).changes ===
    1
  );
}

