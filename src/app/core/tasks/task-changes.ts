import { applyTaskCommunication } from "./task-communication.js";
import { createAppTaskEvents } from "./app-task-emitter.js";
import { createHash } from "node:crypto";
import {
  admitTaskChanges,
  observationCondition,
  type Condition,
  type ResourceObserver,
  type TaskChangeReceipt,
  type TaskChanges,
} from "@may-agent/sdk/app";
import { stateTransaction } from "../../../lib/db/transaction.js";
import { appTaskConfig, type AppTaskRuntimeDescriptor } from "./runtime-definition.js";
import type { AppTaskRuntimeOptions } from "./runtime-options.js";
import {
  applyRunningTaskChanges,
  assertAppTaskClaimCurrent,
  readTaskChangeInputKeys,
  type AppTaskClaim,
} from "./app-task-reconciler.js";
import {
  admitTaskAppRequests,
  mergeTaskConditions,
  linkedTaskAppDependencyConditions,
  resolveTaskRequestCondition,
} from "./dependency-admission.js";

function changeKey(value: unknown): string {
  const encoded = JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)))
      : entry,
  );
  return createHash("sha256").update(encoded).digest("hex");
}

/** One admission path for tool calls and final declarations. Dispatch follows durable caller bookkeeping. */
export function applyTaskChanges(input: {
  opts: AppTaskRuntimeOptions;
  descriptor: AppTaskRuntimeDescriptor;
  claim: AppTaskClaim;
  changes: TaskChanges;
  acceptedLiveEventIds?: number[];
  /** Final settlement joins admission atomically; immediate calls omit it. */
  settle?: (receipt: TaskChangeReceipt) => void;
}): TaskChangeReceipt {
  const admitted = admitTaskChanges(input.changes);
  if (!admitted.ok) throw new Error(admitted.error);
  const changes = admitted.changes;
  const config = appTaskConfig(input.descriptor);
  const publications: Array<() => void> = [];
  const receipt = stateTransaction(config.resourceStore.db, () => {
    const receipt = admit();
    input.settle?.(receipt);
    return receipt;
  });
  function admit(): TaskChangeReceipt {
    assertAppTaskClaimCurrent(config, input.claim);
    if (
      !changes.requests?.length &&
      !changes.conditions?.length &&
      !changes.actions?.length &&
      !changes.communication?.length
    )
      return { requests: [], conditionIds: [], actionsApplied: [] };
    const inputKeys = readTaskChangeInputKeys(config, input.claim, changes.inputKeys, input.acceptedLiveEventIds);
    const resourceObservers = (input.descriptor.app.observers ?? []).filter(
      (obs): obs is ResourceObserver => typeof (obs as ResourceObserver).inspect === "function",
    );
    const existingOpenWatches = new Map(
      config.resourceStore
        .readTaskConditions(input.claim.taskId)
        .filter((entry) => entry.status.state !== "true")
        .map((entry) => [entry.metadata.id, entry.spec as Condition]),
    );
    const conditions = (changes.conditions ?? []).map((condition) => {
      if (!("watch" in condition)) return condition;
      const observer = resourceObservers.find((obs) => obs.id === condition.watch);
      if (!observer) {
        const available = resourceObservers.map((obs) => obs.id).join(", ") || "none";
        throw new Error(
          `Unknown watcher "${condition.watch}" (installed ResourceObservers: ${available}). Use an installed watcher or afterSeconds fallback.`,
        );
      }
      const watchId = `app-watch:${createHash("sha256")
        .update(JSON.stringify([input.descriptor.id, input.claim.taskId, observer.id, condition.resource]))
        .digest("hex")
        .slice(0, 32)}`;
      const expectedSource = `app:${input.descriptor.id}:observer:${observer.id}`;
      const existingSpec = existingOpenWatches.get(watchId);
      const existingExpected =
        existingSpec?.expected && typeof existingSpec.expected === "object" && !Array.isArray(existingSpec.expected)
          ? (existingSpec.expected as Record<string, unknown>)
          : null;
      if (
        existingSpec &&
        existingSpec.type === observer.type &&
        existingSpec.subject === `resource:${condition.resource}` &&
        existingSpec.owner === `app:${input.descriptor.id}` &&
        existingSpec.mode === "continuous" &&
        existingExpected?.source === expectedSource
      ) {
        return { ...structuredClone(existingSpec), id: watchId };
      }
      return observationCondition(
        {
          appId: input.descriptor.id,
          id: observer.id,
          type: observer.type,
          description: observer.description,
          intervalMs: observer.intervalMs,
          timeoutMs: observer.timeoutMs,
        },
        {
          observerId: observer.id,
          id: watchId,
          resource: condition.resource,
          expected: {},
          mode: "continuous",
        },
      );
    });
    const key = changeKey({
      requests: changes.requests ?? [],
      conditions: (changes.conditions ?? []).map((condition) =>
        "watch" in condition
          ? { ...condition, observerType: resourceObservers.find((obs) => obs.id === condition.watch)?.type }
          : condition,
      ),
      actions: changes.actions ?? [],
      inputKeys,
      ...(changes.communication?.length ? { communication: changes.communication } : {}),
    });
    const previous = config.resourceStore.readTaskChangeReceipt(input.claim.taskId, input.claim.generation, key);
    const linked = linkedTaskAppDependencyConditions(config, input.claim.taskId);
    // Effect receipts remain idempotent, but an explicit attention choice is
    // desired state: A -> B -> A must restore A, not replay its obsolete receipt.
    const interestChanged = previous && conditions.some((condition) => {
      if (condition.progress === undefined) return false;
      const id = "requestId" in condition
        ? resolveTaskRequestCondition(config, input.claim, condition.requestId).id : condition.id;
      const saved = linked.all.find((entry) => entry.id === id);
      return saved && (saved.progress ?? "immediate") !== condition.progress;
    });
    if (previous && !interestChanged) return previous;
    for (const action of changes.actions ?? []) {
      const problem = input.descriptor.app.tasks?.validateAction?.(action);
      if (problem) throw new Error(problem);
    }
    for (const condition of conditions) {
      if (!("requestId" in condition)) {
        const problem = input.descriptor.app.tasks?.validateCondition?.(condition);
        if (problem) throw new Error(problem);
      }
    }
    const explicit = mergeTaskConditions(
      conditions.filter((condition): condition is Condition => !("requestId" in condition)),
    );
    mergeTaskConditions([...linked.all, ...explicit], new Set(linked.all.map(({ id }) => id)));
    const submitted = admitTaskAppRequests({
      ...input,
      requests: changes.requests ?? [],
      existingConditions: linked.unfinished,
      deferPublication: (publish) => publications.push(publish),
    });
    const references = conditions.flatMap((condition) => {
      if (!("requestId" in condition)) return [];
      const resolved = submitted.get(condition.requestId) ?? resolveTaskRequestCondition(config, input.claim, condition.requestId);
      const previous = linked.all.find(({ id }) => id === resolved.id);
      const progress = condition.progress ?? previous?.progress ?? (previous ? undefined : "next-wake" as const);
      return [{ ...(previous ?? resolved), ...(progress === undefined ? {} : { progress }) }];
    });
    const declaredIds = new Set([...references, ...explicit].map(({ id }) => id));
    const resolved = mergeTaskConditions(
      [...linked.all, ...references, ...explicit],
      new Set([...references, ...linked.all].map(({ id }) => id)),
    ).filter(({ id }) => declaredIds.has(id));
    const retired = new Set(
      (changes.actions ?? []).flatMap((action) => (action.kind === "retire-condition" ? [action.conditionId] : [])),
    );
    if (resolved.some(({ id }) => retired.has(id)))
      throw new Error("Task changes cannot retire and redeclare the same Condition");
    const actions: NonNullable<TaskChanges["actions"]> = [];
    const actionReceiptKeys: string[] = [];
    const replayedActions: string[] = [];
    for (const action of changes.actions ?? []) {
      const actionKey = changeKey({ action });
      const saved = config.resourceStore.readTaskChangeReceipt(input.claim.taskId, input.claim.generation, actionKey);
      if (saved) replayedActions.push(...saved.actionsApplied);
      else {
        actions.push(action);
        actionReceiptKeys.push(actionKey);
      }
    }
    const communication = changes.communication?.length
      ? applyTaskCommunication(
          config,
          input.claim,
          changes.communication,
          createAppTaskEvents({
            bus: input.opts.bus,
            db: config.resourceStore.db,
            persistDir: input.opts.persistDir,
            appId: input.descriptor.id,
            claim: input.claim,
            communication: true,
          }),
        )
      : undefined;
    return applyRunningTaskChanges(config, input.claim, {
      communication,
      operationKey: key,
      actionReceiptKeys,
      replayedActions,
      requests: [...submitted].map(([id, condition]) => ({ id, requestId: condition.subject.slice("id:".length) })),
      conditions: resolved,
      actions,
      inputKeys,
      facts: changes.facts,
      acceptedLiveEventIds: input.acceptedLiveEventIds,
    });
  }
  for (const publish of publications) publish();
  for (const action of admitted.changes.actions ?? []) {
    if (action.kind === "unblock-task")
      input.opts.bus.emit({
        type: "app.task.ready",
        source: "app-task-changes",
        owner: `app:${input.descriptor.id}`,
        target: { appId: input.descriptor.id, taskId: action.taskId },
        data: { appId: input.descriptor.id, taskId: action.taskId },
      });
  }
  return receipt;
}
const PREFLIGHT_COMPLETE = Symbol("task-change-preflight-complete");

/** Run the authoritative task-change admission path in a transaction that is always rolled back. */
export function preflightTaskChanges(input: Omit<Parameters<typeof applyTaskChanges>[0], "settle"> & {
  settle: (receipt: TaskChangeReceipt) => void;
}): void {
  try {
    applyTaskChanges({
      ...input,
      settle: (receipt) => {
        input.settle(receipt);
        throw PREFLIGHT_COMPLETE;
      },
    });
  } catch (error) {
    if (error === PREFLIGHT_COMPLETE) return;
    throw error;
  }
}
