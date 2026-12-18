/**
 * Task execution context: explicit scoped reads followed by pure projections.
 * No runtime registry, database-path lookup, lifecycle writes, or scheduling.
 */
import type { TaskAttempt } from "@may-agent/sdk/app";
import type { SqliteDb } from "../../../lib/db.js";
import { getAppInboxItem, type AppInboxItem } from "../state/app-inbox-store.js";
import type { AppTaskClaim } from "./app-task-reconciler.js";
import type { AppTaskCondition } from "./app-task-state.js";
import type { AppTaskResourceStore } from "../state/app-task-resource-store.js";
import { canonicalAppEvent } from "../../canonical-app-event.js";
import type { AgentEvent } from "../events/bus.js";
import type { AppTaskContext } from "./app-task-store.js";
import { continuedTaskInputKeys } from "./app-task-inputs.js";
type TaskReconciliationEvents = TaskAttempt["events"];

/** Project the exact persisted attempt batch onto the public workflow contract. */
export function projectAppTaskReconciliationEvents(claim: Pick<AppTaskClaim, "events" | "eventsTruncated">): {
  items: Array<{
    eventId?: number;
    observedAt: string;
    event: ReturnType<typeof canonicalAppEvent>;
  }>;
  throughEventId?: number;
  truncated: boolean;
} {
  const items = claim.events.map((entry) => {
    const eventId = Number(entry.event.eventId);
    return {
      ...(Number.isSafeInteger(eventId) && eventId > 0 ? { eventId } : {}),
      observedAt: entry.observedAt,
      event: canonicalAppEvent(entry.event as AgentEvent),
    };
  });
  const eventIds = items.flatMap((item) => (item.eventId === undefined ? [] : [item.eventId]));
  return {
    items,
    ...(eventIds.length === items.length && eventIds.length > 0 ? { throughEventId: Math.max(...eventIds) } : {}),
    truncated: claim.eventsTruncated,
  };
}

/** Resolve durable return links before asking the executor to judge their facts. */
export function readAppTaskReconciliationEvents(
  store: Pick<AppTaskResourceStore, "readAttempt" | "readTask" | "readTaskContext">,
  claim: Pick<AppTaskClaim, "taskId" | "events" | "eventsTruncated" | "continuedInputKeys">,
): TaskReconciliationEvents {
  const projected: TaskReconciliationEvents = projectAppTaskReconciliationEvents(claim);
  if (claim.continuedInputKeys?.length) {
    const admissions = store.readTaskContext({ taskIds: [], admissionIds: claim.continuedInputKeys }).appTaskAdmissions;
    const generation = store.readTask(claim.taskId)?.metadata.generation;
    projected.continuedInputs = claim.continuedInputKeys.flatMap((key) => {
      const admission = admissions?.[key];
      return admission?.taskId === claim.taskId && generation !== undefined && admission.taskGeneration <= generation &&
        !admission.resultAttemptId && admission.inputEvent
        ? [{ observedAt: admission.admittedAt, event: canonicalAppEvent(admission.inputEvent as AgentEvent) }] : [];
    });
  }
  return projected;
}

/** Live feedback carries the same original ask and accepted dependency facts as a later attempt. */
export function readAppTaskLiveEvent(config: AppTaskContext, taskId: string, event: AgentEvent) {
  const tree = config.resourceStore.readTaskContext({ taskIds: [taskId] });
  const events = [{ event: event as Record<string, unknown>, observedAt: new Date().toISOString() }];
  const projected = readAppTaskReconciliationEvents(config.resourceStore, {
    taskId, events, eventsTruncated: false,
    continuedInputKeys: continuedTaskInputKeys(tree, taskId, events),
  });
  const incoming = projected.items[0]!.event;
  const data = { ...incoming.data };
  delete data.continuedInputs;
  if (projected.continuedInputs?.length) data.continuedInputs = projected.continuedInputs;
  return Object.freeze({ ...incoming, data: Object.freeze(data) });
}

type AppTaskWaitObservation = {
  conditionId: string;
  condition: AppTaskCondition;
  dependency?: Pick<AppInboxItem, "appId" | "status" | "targetTaskId" | "waitingOn"> | null;
};

/** Read only this Task's accepted waits and their exact correlated requests. */
export function readAppTaskWaitPromptContext(
  resourceStore: Pick<AppTaskResourceStore, "readTaskContext">,
  db: SqliteDb | null,
  taskId: string,
) {
  const tree = resourceStore.readTaskContext({ taskIds: [taskId] });
  const resource = tree.resources?.[taskId];
  const waits = (resource?.status.conditionIds ?? []).flatMap((conditionId) => {
    const condition = tree.conditions?.[conditionId];
    if (!condition || condition.status.state === "true") return [];
    const requestId =
      condition.spec.type === "app.dependency.updated" && condition.spec.subject.startsWith("id:")
        ? condition.spec.subject.slice(3)
        : "";
    return [
      {
        conditionId,
        condition,
        dependency: requestId && db ? getAppInboxItem(db, requestId) : null,
      },
    ];
  });
  const projected = projectAppTaskWaitPromptContext(waits);
  return {
    ...projected,
    ...(Number.isSafeInteger(resource?.status.reviewAt) && Number(resource?.status.reviewAt) > 0
      ? { reviewAt: Number(resource!.status.reviewAt) }
      : {}),
  };
}

/** Current accepted waits supplied to every executor before it judges feedback. */
export function projectAppTaskWaitPromptContext(waits: readonly AppTaskWaitObservation[]): {
  open: Array<{
    conditionId: string;
    conditionGeneration: number;
    type: string;
    subject: string;
    state: string;
    progress?: "immediate" | "next-wake";
    dependency?: {
      requestId: string;
      appId: string;
      status: string;
      targetTaskId?: string;
      resolvedTaskId?: string;
      report?: unknown;
      reports?: Partial<Record<"progress" | "failure", unknown>>;
    };
  }>;
  note: string;
} {
  const open = waits.flatMap(({ conditionId, condition, dependency: item }) => {
    if (!condition || condition.status.state === "true") return [];
    const requestId =
      condition.spec.type === "app.dependency.updated" && condition.spec.subject.startsWith("id:")
        ? condition.spec.subject.slice(3)
        : "";
    return [
      {
        conditionId,
        conditionGeneration: condition.metadata.generation,
        type: condition.spec.type,
        subject: condition.spec.subject,
        state: condition.status.state,
        ...(requestId ? { progress: condition.spec.progress ?? "immediate" as const } : {}),
        ...(item
          ? {
              dependency: {
                requestId,
                appId: item.appId,
                status: item.status,
                ...(item.targetTaskId ? { targetTaskId: item.targetTaskId } : {}),
                ...(item.waitingOn?.kind === "task" ? { resolvedTaskId: item.waitingOn.id } : {}),
                ...(condition.status.reports ? { reports: condition.status.reports }
                  : condition.status.state === "false" && condition.status.observed ? { report: condition.status.observed } : {}),
              },
            }
          : {}),
      },
    ];
  });
  return {
    open,
    note: "These accepted waits remain part of the Task's state. Judge new facts against the goal and these obligations. Return waiting without redeclaring unchanged waits; code retains their identities and observations. Propose new or changed work only when the goal requires it, never merely because a wait was absent from prose or child summaries.",
  };
}
