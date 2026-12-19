import { readVerifiedApprovalDecision } from "@may-agent/sdk/app";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { commitTaskMutation, type AppTaskContext, type TaskTree } from "./app-task-store.js";
import { taskEventPredatesReopening, type AppTaskCondition } from "./app-task-state.js";
import { isHumanActionOwner } from "./human-condition.js";
import { AppTaskResourceStore } from "../state/app-task-resource-store.js";

export type AppTaskConditionWake = {
  conditionId: string;
  taskId: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, stableValue(entry)]),
  );
}

function resourceObservationFingerprint(event: Record<string, unknown>): string | undefined {
  const explicit = eventField(event, "fingerprint");
  if (typeof explicit === "string" && explicit) return explicit;
  if (!isRecord(event.data)) return undefined;
  const { resource: _resource, ...value } = event.data;
  return createHash("sha256")
    .update(JSON.stringify(stableValue({ value })))
    .digest("hex");
}

function resourceObservationDeliveryFingerprint(event: Record<string, unknown>): string | undefined {
  const fingerprint = resourceObservationFingerprint(event);
  return fingerprint === undefined ? undefined : `${fingerprint}:${isTerminalResourceEvent(event) ? 1 : 0}`;
}

function matchesDeliveredResourceObservation(delivered: unknown, event: Record<string, unknown>): boolean {
  const fingerprint = resourceObservationFingerprint(event);
  const deliveryFingerprint = resourceObservationDeliveryFingerprint(event);
  return deliveryFingerprint !== undefined && (
    stableEquals(delivered, deliveryFingerprint) ||
    (!isTerminalResourceEvent(event) && stableEquals(delivered, fingerprint))
  );
}

function sameEvent(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  const leftId = Number(left.eventId);
  const rightId = Number(right.eventId);
  if (Number.isSafeInteger(leftId) && leftId > 0 && Number.isSafeInteger(rightId) && rightId > 0) {
    return leftId === rightId;
  }
  return JSON.stringify(stableValue(left)) === JSON.stringify(stableValue(right));
}

function isCondition(value: unknown): value is AppTaskCondition {
  if (!isRecord(value) || !isRecord(value.metadata) || !isRecord(value.spec) || !isRecord(value.status)) {
    return false;
  }
  return (
    typeof value.metadata.id === "string" &&
    Number.isInteger(value.metadata.generation) &&
    Number.isInteger(value.metadata.resourceVersion) &&
    typeof value.spec.type === "string" &&
    typeof value.spec.subject === "string" &&
    ["unknown", "false", "true"].includes(String(value.status.state))
  );
}

function eventField(event: Record<string, unknown>, ...names: string[]): unknown {
  // Time comparisons use the envelope, never a similarly named payload field.
  if (names.length === 1 && names[0] === "timestamp") return event.timestamp;
  for (const name of names) {
    if (event[name] !== undefined) return event[name];
  }
  const target = isRecord(event.target) ? event.target : {};
  for (const name of names) {
    if (target[name] !== undefined) return target[name];
  }
  const data = isRecord(event.data) ? event.data : {};
  for (const name of names) {
    if (data[name] !== undefined) return data[name];
  }
  return undefined;
}

function approvalTargetsTask(
  appId: string,
  taskId: string,
  taskGeneration: number,
  condition: AppTaskCondition,
  event: Record<string, unknown>,
): boolean {
  if (condition.spec.type !== "project.approval.submitted" || !isHumanActionOwner(condition.spec.owner)) return true;
  const proposal = isRecord(event.data) && isRecord(event.data.proposal) ? event.data.proposal : {};
  return (
    eventField(event, "appId") === appId &&
    eventField(event, "taskId") === taskId &&
    proposal.taskGeneration === taskGeneration
  );
}

function normalizedState(value: unknown): string {
  const state = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (["converged", "complete", "completed", "success", "succeeded"].includes(state)) return "done";
  return state;
}

function stableEquals(left: unknown, right: unknown): boolean {
  return JSON.stringify(stableValue(left)) === JSON.stringify(stableValue(right));
}

function orderedComparablePair(left: unknown, right: unknown): [number | string, number | string] | null {
  const leftNumber = typeof left === "number" ? left : typeof left === "string" ? Number(left) : NaN;
  const rightNumber = typeof right === "number" ? right : typeof right === "string" ? Number(right) : NaN;
  if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber)) return [leftNumber, rightNumber];
  if (typeof left === "string" && typeof right === "string") return [left, right];
  return null;
}

function matchesComparator(actual: unknown, expected: unknown): boolean {
  if (!isRecord(expected)) return false;
  const operators = ["gt", "gte", "lt", "lte"].filter((key) => key in expected);
  if (operators.length === 0) return false;
  const pair = operators
    .map((operator) => [operator, orderedComparablePair(actual, expected[operator])] as const)
    .every(([, comparable]) => comparable !== null);
  if (!pair) return false;
  return operators.every((operator) => {
    const comparable = orderedComparablePair(actual, expected[operator]);
    if (!comparable) return false;
    const [left, right] = comparable;
    switch (operator) {
      case "gt":
        return left > right;
      case "gte":
        return left >= right;
      case "lt":
        return left < right;
      case "lte":
        return left <= right;
      default:
        return false;
    }
  });
}

function typedSubject(subject: string): { field: string; value: string } | null {
  const separator = subject.indexOf(":");
  if (separator <= 0 || separator === subject.length - 1) return null;
  const kind = subject.slice(0, separator);
  const field =
    (
      {
        task: "taskId",
        session: "sessionId",
        "workflow-run": "workflowRunId",
        metric: "metricId",
        alert: "alertId",
        project: "project",
        "pipeline-run": "pipelineRunId",
        "pull-request": "pullRequestId",
      } as Record<string, string>
    )[kind] ?? (/^[A-Za-z][A-Za-z0-9_.-]*$/.test(kind) ? kind : "");
  return field ? { field, value: subject.slice(separator + 1) } : null;
}

function fieldAliases(field: string): string[] {
  return (
    {
      taskId: ["taskId", "task_id"],
      sessionId: ["sessionId", "session_id"],
      workflowRunId: ["workflowRunId", "workflow_run_id", "runId"],
      metricId: ["metricId", "metric_id"],
      alertId: ["alertId", "alert_id"],
      project: ["project", "projectId", "project_id"],
      pipelineRunId: ["pipelineRunId", "pipeline_run_id", "runId", "run_id"],
      pullRequestId: ["pullRequestId", "pull_request_id", "prId", "pr_id"],
    }[field] ?? [field]
  );
}

function matchesExpectedValue(expected: unknown, event: Record<string, unknown>): boolean {
  const actual = eventField(event, "state", "status", "disposition", "result", "outcome");
  return typeof expected === "string"
    ? normalizedState(actual) === normalizedState(expected)
    : stableEquals(actual, expected);
}

function matchesExpectedField(expected: Record<string, unknown>, event: Record<string, unknown>): boolean {
  const expectedField = expected.field;
  // The default state/status comparison can be combined with named constraints,
  // e.g. { equals: "ready", timestamp: { gte: requestedAt } }.
  if (typeof expectedField !== "string" || !expectedField.trim())
    return !("equals" in expected) || matchesExpectedValue(expected.equals, event);
  const actual = eventField(event, ...fieldAliases(expectedField));
  const anyOf = expected.anyOf;
  if (Array.isArray(anyOf)) {
    return anyOf.some((candidate) => stableEquals(candidate, actual));
  }
  if ("equals" in expected) {
    return stableEquals(expected.equals, actual);
  }
  if ("notEquals" in expected) {
    return actual !== undefined && !stableEquals(expected.notEquals, actual);
  }
  return matchesComparator(actual, expected);
}

function matchesExpectedRecord(expected: Record<string, unknown>, event: Record<string, unknown>): boolean {
  if (!matchesExpectedField(expected, event)) return false;
  return Object.entries(expected).every(([field, value]) => {
    if (
      field === "field" ||
      field === "anyOf" ||
      field === "equals" ||
      field === "notEquals" ||
      field === "gt" ||
      field === "gte" ||
      field === "lt" ||
      field === "lte"
    ) {
      return true;
    }
    if ((field === "allowedDecisions" || field === "acceptedDecisions") && Array.isArray(value)) {
      const actualDecision = eventField(event, "decision");
      return value.some((candidate) => stableEquals(candidate, actualDecision));
    }
    const actual = eventField(event, ...fieldAliases(field));
    return matchesComparator(actual, value) || stableEquals(actual, value);
  });
}

function isTerminalResourceEvent(event: Record<string, unknown>): boolean {
  return eventField(event, "closed") === true;
}

function isResourceObservationCondition(condition: AppTaskCondition): boolean {
  const expected = condition.spec.expected;
  return isRecord(expected) && typeof expected.source === "string" &&
    expected.source.startsWith("app:") && expected.source.includes(":observer:");
}

export function matchesResourceObserverScope(
  condition: AppTaskCondition,
  event: Record<string, unknown>,
): boolean {
  if (condition.spec.type !== event.type || !isResourceObservationCondition(condition)) return false;
  const subject = typedSubject(condition.spec.subject);
  if (!subject || String(eventField(event, ...fieldAliases(subject.field)) ?? "") !== subject.value) return false;
  const expected = condition.spec.expected as Record<string, unknown>;
  const correlation = Object.fromEntries(
    ["source", "timestamp"]
      .filter((field) => field in expected)
      .map((field) => [field, expected[field]]),
  );
  return matchesExpectedRecord(correlation, event);
}

function matchesTerminalResourceRoute(condition: AppTaskCondition, event: Record<string, unknown>): boolean {
  return isTerminalResourceEvent(event) && matchesResourceObserverScope(condition, event);
}

function matches(condition: AppTaskCondition, event: Record<string, unknown>, includeTerminalRoute = true): boolean {
  if (condition.spec.type !== event.type) return false;
  if (condition.spec.type === "project.approval.submitted" && isHumanActionOwner(condition.spec.owner)) {
    const approval = readVerifiedApprovalDecision({
      type: condition.spec.type,
      source: typeof event.source === "string" ? event.source : undefined,
      data: isRecord(event.data) ? event.data : event,
    });
    if (!approval) return false;
    const { proposal, decision } = approval;
    const expected = condition.spec.expected;
    if (
      proposal.conditionId !== condition.metadata.id ||
      proposal.conditionGeneration !== condition.metadata.generation ||
      proposal.subject !== condition.spec.subject ||
      proposal.requestedAction !== condition.spec.requestedAction?.trim() ||
      !isDeepStrictEqual(proposal.expected, expected) ||
      !isRecord(expected)
    )
      return false;
    const allowed = [expected.anyOf, expected.allowedDecisions, expected.acceptedDecisions].filter(Array.isArray);
    // The exact proposal supplies the reviewed scope. The human supplies only
    // the decision; check all constraints here at both ingress and Task wake.
    return (
      allowed.length > 0 &&
      allowed.every((choices) => choices.some((choice: unknown) => isDeepStrictEqual(choice, decision))) &&
      matchesExpectedRecord(expected, { data: { ...expected, decision } })
    );
  }
  const subject = typedSubject(condition.spec.subject);
  if (!subject) return false;
  if (String(eventField(event, ...fieldAliases(subject.field)) ?? "") !== subject.value) return false;

  if (isRecord(condition.spec.expected)) {
    return matchesExpectedRecord(condition.spec.expected, event) ||
      (includeTerminalRoute && matchesTerminalResourceRoute(condition, event));
  }

  return matchesExpectedValue(condition.spec.expected, event) ||
    (includeTerminalRoute && matchesTerminalResourceRoute(condition, event));
}

/** Shared matcher for per-App and global indexed Condition routes. */
function isAppInputReport(condition: AppTaskCondition, event: Record<string, unknown>): boolean {
  return condition.spec.type === "app.dependency.updated" && event.type === condition.spec.type &&
    condition.metadata.id.startsWith("app-request:") &&
    condition.spec.subject === `id:${String(eventField(event, "id") ?? "")}` &&
    eventField(event, "kind") === "app" && ["blocked", "progress"].includes(String(eventField(event, "status"))) &&
    stableEquals(condition.spec.expected, { field: "status", equals: "done" });
}

type ReportKind = "progress" | "failure" | "unknown";

/** Old wire status `blocked` covered both progress and failure. Read its exact
 * source attempt without rewriting the immutable publication or guessing from prose. */
function reportKind(event: Record<string, unknown>, store?: AppTaskResourceStore): ReportKind {
  const declared = eventField(event, "reportKind");
  if (declared === "progress" || declared === "failure") return declared;
  if (eventField(event, "state", "status") === "progress") return "progress";
  const source = eventField(event, "source");
  const attemptId = eventField(event, "reportAttemptId");
  const taskId = eventField(event, "taskId");
  if (typeof source !== "string" || !source.startsWith("app-inbox:") || typeof attemptId !== "string")
    return "failure";
  const appId = source.slice("app-inbox:".length);
  const attempt = store && appId && AppTaskResourceStore.inspectFromDb(store.db, appId).readAttempt(attemptId);
  if (!attempt || attempt.taskId !== taskId) return "unknown";
  if (attempt.acceptedResult?.state === "waiting") return "progress";
  return attempt.acceptedResult?.state === "incomplete" || attempt.state === "failed" ? "failure" : "unknown";
}

function observedReports(condition: AppTaskCondition, store?: AppTaskResourceStore) {
  const reports = { ...condition.status.reports };
  const observed = condition.status.observed;
  if (isRecord(observed) && ["progress", "blocked"].includes(String(observed.state))) {
    const kind = reportKind(observed, store);
    reports[kind] ??= kind === "progress" ? { ...observed, state: "progress" } : observed;
  }
  return reports;
}

export function matchesAppTaskCondition(
  condition: unknown,
  event: Record<string, unknown>,
  store?: AppTaskResourceStore,
): condition is AppTaskCondition {
  if (!isCondition(condition) || condition.status.state === "true") return false;
  if (matches(condition, event)) {
    const tracksDelivery = condition.spec.mode === "continuous" ||
      (isResourceObservationCondition(condition) && isTerminalResourceEvent(event));
    const deliveryFingerprint = tracksDelivery ? resourceObservationDeliveryFingerprint(event) : undefined;
    if (store && deliveryFingerprint !== undefined) {
      const route = store.readConditionRoutes(condition.spec.type)
        .find((candidate) => candidate.condition.metadata.id === condition.metadata.id);
      if (route?.taskIds.length && route.taskIds.every((taskId) =>
        matchesDeliveredResourceObservation(condition.status.deliveredFingerprints?.[taskId], event))) return false;
    }
    return true;
  }
  if (!isAppInputReport(condition, event)) return false;
  const kind = reportKind(event, store);
  const reports = observedReports(condition, store);
  const previous = reports[kind];
  // A consumed old single-report revision superseded earlier legacy receipts.
  // Keep that boundary if its attempt has aged out; it must not suppress the
  // independently selected failure/progress facts of the current contract.
  if (reports.unknown && eventField(event, "status") === "blocked" && !eventField(event, "reportKind") &&
      Number(eventField(event, "reportRevision") ?? 1) <= Number(reports.unknown.reportRevision ?? 1)) return false;
  // Historical progress used the blocked wire status. An exact old receipt
  // does not become a new report merely because its spelling is now corrected.
  if (Object.values(reports).some((report) => report.reportAttemptId &&
      report.reportAttemptId === eventField(event, "reportAttemptId") &&
      Number(report.reportRevision ?? 1) === Number(eventField(event, "reportRevision") ?? 1))) return false;
  return !previous || (Number.isSafeInteger(eventField(event, "reportRevision")) &&
    Number(eventField(event, "reportRevision")) > Number(previous.reportRevision ?? 1));
}

/** Recognize the facts that belong to a wait, including an already observed fact. */
export function matchesAppTaskConditionFacts(condition: unknown, event: Record<string, unknown>): condition is AppTaskCondition {
  return isCondition(condition) && (matches(condition, event) || isAppInputReport(condition, event));
}

function observation(event: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(event.type === "app.dependency.updated" && ["blocked", "progress"].includes(String(eventField(event, "status")))
      ? { summary: eventField(event, "summary"), response: eventField(event, "response"),
          reportAttemptId: eventField(event, "reportAttemptId"),
          reportRevision: eventField(event, "reportRevision"),
          reportKind: eventField(event, "reportKind"),
          result: eventField(event, "result"), facts: eventField(event, "facts") }
      : {}),
    eventType: event.type,
    source: event.source,
    taskId: eventField(event, "taskId", "task_id"),
    sessionId: eventField(event, "sessionId", "session_id"),
    workflowRunId: eventField(event, "workflowRunId", "workflow_run_id", "runId"),
    pipelineRunId: eventField(event, "pipelineRunId", "pipeline_run_id", "runId", "run_id"),
    pullRequestId: eventField(event, "pullRequestId", "pull_request_id", "prId", "pr_id"),
    sourceCommit: eventField(event, "sourceCommit", "source_commit"),
    fingerprint: eventField(event, "fingerprint"),
    closed: eventField(event, "closed"),
    merged: eventField(event, "merged"),
    state: eventField(event, "state", "status", "disposition", "result", "outcome"),
    timestamp: event.timestamp,
  };
}

function applyConditionEvent(
  tree: TaskTree,
  event: Record<string, unknown>,
  wakes: Map<string, AppTaskConditionWake>,
  allowedTaskIds?: ReadonlySet<string>,
  changedConditionIds?: Set<string>,
  store?: AppTaskResourceStore,
  blockedConditionIds?: ReadonlySet<string>,
): boolean {
  const now = new Date().toISOString();
  let changed = false;
  const eventWakes = new Map<string, AppTaskConditionWake>();

  for (const [id, condition] of Object.entries(tree.conditions ?? {})) {
    if (blockedConditionIds?.has(id)) continue;
    if (!isCondition(condition)) continue;
    const report = isAppInputReport(condition, event);
    const predicateMatched = report
      ? matchesAppTaskCondition(condition, event, store)
      : matches(condition, event, false);
    const terminal = !report && isResourceObservationCondition(condition) &&
      isTerminalResourceEvent(event) && matches(condition, event);
    if (!predicateMatched && !terminal) continue;
    const kind = report ? reportKind(event, store) : undefined;
    const continuous = condition.spec.mode === "continuous";
    const tracksDelivery = continuous || terminal;
    const fingerprint = tracksDelivery ? resourceObservationFingerprint(event) : undefined;
    const deliveryFingerprint = tracksDelivery ? resourceObservationDeliveryFingerprint(event) : undefined;
    const observed = {
      ...observation(event),
      ...(fingerprint !== undefined ? { fingerprint } : {}),
      ...(kind === "progress" ? { state: "progress" } : {}),
    };
    const activeResources = Object.values(tree.resources ?? {}).filter(
      (resource) =>
        (["waiting", "running", "pending"].includes(resource.status.phase) ||
          (continuous && resource.status.phase === "converged") ||
          (resource.status.phase === "attention" && Boolean(resource.status.retryExhausted))) &&
        resource.status.conditionIds?.includes(id) &&
        !taskEventPredatesReopening(resource, event) &&
        approvalTargetsTask(tree.project ?? "", resource.metadata.id, resource.metadata.generation, condition, event),
    );
    const deliveredFingerprints = condition.status.deliveredFingerprints ?? {};
    const waitingResources = activeResources.filter((resource) =>
      (!allowedTaskIds || allowedTaskIds.has(resource.metadata.id)) &&
      (!tracksDelivery || deliveryFingerprint === undefined ||
        !matchesDeliveredResourceObservation(deliveredFingerprints[resource.metadata.id], event))
    );
    // Exhaustion stops automatic execution, not observation of retained waits.
    // Only a Task that still owns the Condition can admit its evidence.
    if (waitingResources.length === 0) continue;
    if (condition.status.state !== "true") {
      condition.metadata.resourceVersion += 1;
      const nextDeliveredFingerprints = tracksDelivery && deliveryFingerprint !== undefined
        ? Object.fromEntries([
            ...Object.entries(deliveredFingerprints),
            ...waitingResources.map((resource) => [resource.metadata.id, deliveryFingerprint] as const),
          ])
        : deliveredFingerprints;
      const linkedTaskIds = terminal && store
        ? store.readConditionRoutes(condition.spec.type)
            .find((route) => route.condition.metadata.id === condition.metadata.id)?.taskIds ?? []
        : activeResources.map((resource) => resource.metadata.id);
      const terminalDeliveredToAll = terminal && deliveryFingerprint !== undefined && linkedTaskIds.length > 0 &&
        linkedTaskIds.every((taskId) => matchesDeliveredResourceObservation(nextDeliveredFingerprints[taskId], event));
      const satisfied = predicateMatched && !report && (terminal ? terminalDeliveredToAll : !continuous);
      condition.status = {
        ...condition.status,
        observedGeneration: condition.metadata.generation,
        state: satisfied ? "true" : "false",
        observed,
        ...(tracksDelivery && fingerprint !== undefined ? { deliveredFingerprints: nextDeliveredFingerprints } : {}),
        ...(kind ? { reports: { ...observedReports(condition, store),
          [kind]: observed,
        } } : {}),
        observedAt: now,
        facts: [`event:${String(event.type)}`, ...(event.source ? [`source:${String(event.source)}`] : [])],
      };
      changedConditionIds?.add(id);
      changed = true;
    }
    // A quiet report updates the saved wait context, not the runnable input queue.
    // Exact Condition matches (including explicit interest in a partial fact),
    // failures and legacy waits retain immediate delivery.
    if (kind === "progress" && condition.spec.progress === "next-wake") continue;
    for (const resource of waitingResources) {
      const taskId = resource.metadata.id;
      if (continuous && resource.status.phase === "converged") resource.status.phase = "pending";
      if (eventWakes.has(taskId)) continue;
      const pending = tree.taskTriggers?.[taskId];
      const pendingEvents = pending?.events?.length ? pending.events : pending?.event ? [{ event: pending.event }] : [];
      if (pendingEvents.some((entry) => sameEvent(entry.event, event))) continue;
      eventWakes.set(taskId, {
        conditionId: id,
        taskId,
      });
    }
  }

  for (const wake of eventWakes.values()) {
    const resource = tree.resources?.[wake.taskId];
    if (!resource) continue;
    const previous = tree.taskTriggers?.[wake.taskId];
    const priorEvents = previous?.events?.length
      ? previous.events
      : previous?.event
        ? [{ event: previous.event, observedAt: previous.observedAt }]
        : [];
    const events = priorEvents.some((entry) => sameEvent(entry.event, event))
      ? priorEvents
      : [...priorEvents, { event: structuredClone(event), observedAt: now }];
    tree.taskTriggers = {
      ...(tree.taskTriggers ?? {}),
      [wake.taskId]: {
        taskId: wake.taskId,
        taskGeneration: resource.metadata.generation,
        resourceVersion: (previous?.resourceVersion ?? 0) + 1,
        events,
        event: structuredClone(previous?.event ?? event),
        observedAt: now,
      },
    };
    wakes.set(wake.taskId, wake);
    changed = true;
  }

  return changed;
}

function saveConditionMutation(
  config: AppTaskContext,
  tree: TaskTree,
  wakes: ReadonlyMap<string, AppTaskConditionWake>,
  changedConditionIds: ReadonlySet<string>,
): void {
  const taskIds = new Set<string>(wakes.keys());
  for (const resource of Object.values(tree.resources ?? {})) {
    if (resource.status.conditionIds?.some((id) => changedConditionIds.has(id))) {
      taskIds.add(resource.metadata.id);
    }
  }
  const resources = [...taskIds].flatMap((taskId) => {
    const resource = tree.resources?.[taskId];
    return resource ? [resource] : [];
  });
  const fences = resources.map((resource) => ({
    taskId: resource.metadata.id,
    resourceVersion: resource.metadata.resourceVersion,
    generation: resource.metadata.generation,
    currentAttemptId: resource.status.currentAttemptId ?? null,
  }));
  for (const resource of resources) {
    if (wakes.has(resource.metadata.id)) resource.metadata.resourceVersion += 1;
  }
  commitTaskMutation(config, tree, {
    resourceMutation: {
      fences,
      tasks: resources.flatMap((resource) =>
        wakes.has(resource.metadata.id)
          ? [
              {
                resource,
                ...(tree.taskTriggers?.[resource.metadata.id]
                  ? { trigger: tree.taskTriggers[resource.metadata.id] }
                  : {}),
                ready: true,
              },
            ]
          : [],
      ),
      conditions: [...changedConditionIds].flatMap((id) => (tree.conditions?.[id] ? [tree.conditions[id]] : [])),
    },
  });
}

/**
 * Re-evaluate one already-persisted event against the current Condition level.
 *
 * The task reconciler uses this when an event arrived while a task was running
 * and the task only declared its next wait at the end of that attempt.
 */
export function applyAppTaskConditionEvent(tree: TaskTree, event: Record<string, unknown>, store?: AppTaskResourceStore): AppTaskConditionWake[] {
  const wakes = new Map<string, AppTaskConditionWake>();
  applyConditionEvent(tree, event, wakes, undefined, undefined, store);
  return [...wakes.values()];
}

/** Read-only canonical-state preflight used before the App router chooses a route. */
export function matchingAppTaskConditionTaskIds(
  config: AppTaskContext,
  event: Record<string, unknown>,
  allowedTaskIds?: Iterable<string>,
  blockedConditionIds?: ReadonlySet<string>,
): string[] {
  const allowed = allowedTaskIds ? new Set(allowedTaskIds) : undefined;
  const eventType = typeof event.type === "string" ? event.type : "";
  const routes = config.resourceStore.readConditionRoutes(eventType, allowed);
  const matched = new Set<string>();
  for (const { condition, taskIds } of routes ?? []) {
    if (blockedConditionIds?.has(condition.metadata.id)) continue;
    if (!matchesAppTaskCondition(condition, event, config.resourceStore)) continue;
    for (const taskId of taskIds) {
      if (allowed && !allowed.has(taskId)) continue;
      if (
        condition.spec.type === "project.approval.submitted" && isHumanActionOwner(condition.spec.owner) &&
        !approvalTargetsTask(config.resourceStore.appId, taskId,
          config.resourceStore.readTask(taskId)?.metadata.generation ?? -1, condition, event)
      ) {
        continue;
      }
      matched.add(taskId);
    }
  }
  return [...matched].sort();
}

/** Persist one fact only for the exact task Conditions selected in preflight. */
export function trackAppTaskConditionEventForTasks(
  config: AppTaskContext,
  event: Record<string, unknown>,
  taskIds: Iterable<string>,
  blockedConditionIds?: ReadonlySet<string>,
): AppTaskConditionWake[] {
  const allowed = new Set(taskIds);
  if (allowed.size === 0) return [];
  // Capture Task versions before checking receipts; a concurrent claim after
  // this read invalidates the mutation instead of reintroducing consumed input.
  const tree = config.resourceStore.readTaskContext({ taskIds: allowed }, { includeHistory: false, childLimit: 0 });
  for (const taskId of allowed) {
    // A first delivery or a still-pending receipt remains eligible.
    if (!config.resourceStore.hasTaskEvent(taskId, event)) continue;
    // Worker publication links input before first relay/Condition matching.
    const pending = tree.taskTriggers?.[taskId];
    if ((pending?.events ?? (pending ? [{ event: pending.event }] : [])).some((entry) => sameEvent(entry.event, event)))
      continue;
    // Consuming a wake does not erase evidence for a newly declared wait.
    // The current Condition must still need and match this observation.
    const provesOpenCondition = tree.resources?.[taskId]?.status.conditionIds?.some(
      (id) =>
        !blockedConditionIds?.has(id) &&
        matchesAppTaskCondition(tree.conditions?.[id], event, config.resourceStore),
    );
    if (!provesOpenCondition) allowed.delete(taskId);
  }
  if (allowed.size === 0) return [];
  const wakes = new Map<string, AppTaskConditionWake>();
  const changedConditionIds = new Set<string>();
  if (applyConditionEvent(tree, event, wakes, allowed, changedConditionIds, config.resourceStore, blockedConditionIds)) {
    saveConditionMutation(config, tree, wakes, changedConditionIds);
  }
  return [...wakes.values()];
}
