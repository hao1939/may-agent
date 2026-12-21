import {
  ExecutionDeferredError,
  taskAgentResultSchema as appTaskAgentResultSchema,
  type TaskAttempt,
  type TaskExecutor,
  type TaskExecutorName,
  type TaskReconcileResult,
} from "@may-agent/sdk/app";
import { getDb } from "../../../lib/db/connection.js";
import type { TaskBinding } from "../../../lib/persistence.js";
import { appDependencyCatalog } from "../../app-dependency-catalog.js";
import type { EventEnvelope } from "../events/bus.js";
import { EVENT_ROW_ID, eventData, type AgentEvent } from "../events/bus.js";
import { readTaskEventTarget } from "../events/task-target.js";
import { readInstalledAppContract } from "../reads/app-contract.js";
import { readCreatedTasks } from "../reads/task-created.js";
import { createRuntimeAppRead, readRuntimeTaskView } from "../reads/app-read.js";
import { boundedAppRequestConversation } from "../reads/conversation-context.js";
import { readTaskWorkload, runtimeWorkloadSource } from "../reads/task-workload.js";
import { listConversationInputRequests } from "../state/conversation-requests.js";
import { attemptSessionIds } from "./app-task-state.js";
import { readAppConversationResource, readConversationContext } from "../state/conversations.js";
import {
  readAppTaskLiveEvent,
  readAppTaskReconciliationEvents,
  readAppTaskWaitPromptContext,
} from "./app-task-context.js";
import {
  createAppTaskEvents,
  subscribeAppTaskPublications,
  type AppTaskEmission,
  type AppTaskEvents,
} from "./app-task-emitter.js";
import { readTaskInputs, taskInputAdmissionKeys } from "./app-task-inputs.js";
import { loadPersistedEvent } from "../events/persisted.js";
import { type AppTaskExecutionPaths } from "./app-task-output-paths.js";
import {
  APP_TASK_ATTEMPT_LEASE_DURATION_MS,
  readTaskChangeInputKeys,
  recordAppTaskAttemptSession,
  renewAppTaskAttemptLease,
  validateTaskFinalSettlement,
  type AppTaskChildContext,
  type AppTaskClaim,
  type AppTaskLiveSnapshot,
} from "./app-task-reconciler.js";
import { ResourceTaskMutationStaleError } from "./app-task-store.js";
import type { TaskAgentInput, TaskCallScope, WorkflowCapability } from "./execution.js";
import { normalizeTaskHandlerResult, type TaskCapabilityRun } from "./result.js";
import { appTaskConfig, configuredRegistryEntries, type AppTaskRuntimeDescriptor } from "./runtime-definition.js";
import type { AppTaskRuntimeOptions } from "./runtime-options.js";
import {
  assertCommunicationRequestsSettled,
  readTaskCommunicationInput,
  taskResultCommunication,
} from "./task-communication.js";

import { applyTaskChanges, preflightTaskChanges } from "./task-changes.js";

const APP_TASK_AGENT_TIMEOUT_MS = 15 * 60_000;

const APP_TASK_WORKFLOW_TIMEOUT_MS = 30 * 60_000;

const MAX_TASK_ATTEMPT_MS = 2 ** 31 - 1;
const MAX_ASSIGNMENT_MODEL_CALLS = 1_200;

class ModelCallLimitExceeded extends Error {}

function resolveTaskMaxAttemptMs(
  descriptor: AppTaskRuntimeDescriptor,
  claim: AppTaskClaim,
): number | "unlimited" | undefined {
  const policy = descriptor.app.tasks?.maxAttemptMs;
  if (policy === undefined) return undefined;
  const resolved =
    typeof policy === "function"
      ? policy(structuredClone({ ...claim.intent, agent: claim.intent.agent ?? claim.agent }))
      : policy;
  if (resolved === undefined || resolved === "unlimited") return resolved;
  if (!Number.isSafeInteger(resolved) || resolved <= 0 || resolved > MAX_TASK_ATTEMPT_MS) {
    throw new Error(
      `App ${descriptor.id} task maxAttemptMs must be an integer from 1 to ${MAX_TASK_ATTEMPT_MS} or unlimited`,
    );
  }
  return resolved;
}

/** Core-owned input for one claimed execution, before choosing its adapter. */
export type TaskAttemptInput = {
  dispatch?: import("./controller.js").AppTaskDispatch;
  opts: AppTaskRuntimeOptions;
  descriptor: AppTaskRuntimeDescriptor;
  claim: AppTaskClaim;
  executionPaths: AppTaskExecutionPaths;
  childContext: AppTaskChildContext;
  taskSnapshot: AppTaskLiveSnapshot;
  event?: EventEnvelope;
};

/** The selected adapter uses the already-open attempt; it does not own its lifetime. */
export type TaskHandlerInput = TaskAttemptInput & {
  callScope?: TaskCallScope;
  attempt: TaskAttempt;
  taskEvents: AppTaskEvents;
  acceptedLiveEventIds(): number[];
};

export function hasLiveAppTaskSession(opts: AppTaskRuntimeOptions, sessionId: string): boolean {
  return opts.sessions?.isLive(sessionId) ?? true;
}

export function interruptSupersededAgentSession(
  opts: AppTaskRuntimeOptions,
  sessionId: string,
  reason: string,
  taskId?: string,
  expectedBinding?: TaskBinding,
): boolean {
  if (!opts.sessions)
    throw new Error("Task session recovery is unavailable; retained session ownership cannot be replaced safely");
  if (!opts.sessions.interrupt(sessionId, reason, taskId, expectedBinding)) {
    throw new Error(
      `Task session recovery was not confirmed for ${sessionId}; retained session ownership cannot be replaced safely`,
    );
  }
  return true;
}

export async function runTaskWorkflow(
  input: TaskHandlerInput & { capability: WorkflowCapability },
): Promise<TaskCapabilityRun> {
  const { opts, descriptor, claim, ...execution } = input;
  const executeWorkflow = opts.workflows?.execute ?? opts.runner?.executeWorkflow;
  if (!executeWorkflow)
    return {
      handlerResult: {
        state: "error",
        summary: "Task workflow runner is not installed",
        facts: [],
        actions: [],
      },
      runId: null,
      unavailable: true,
    };
  const coordinationMaxAttemptMs = input.dispatch?.coordination
    ? descriptor.app.tasks!.coordination!.maxAttemptMs
    : undefined;
  if (coordinationMaxAttemptMs === undefined && input.attempt.maxAttemptMs === "unlimited")
    return {
      handlerResult: {
        state: "error",
        summary:
          "Task workflow executor requires a bounded maxAttemptMs; unlimited is only supported for ongoing native executors",
        facts: [],
        actions: [],
      },
      runId: null,
      executionFailed: true,
    };
  const policyLimitMs =
    typeof input.attempt.maxAttemptMs === "number"
      ? coordinationMaxAttemptMs !== undefined
        ? Math.min(input.attempt.maxAttemptMs, coordinationMaxAttemptMs)
        : input.attempt.maxAttemptMs
      : coordinationMaxAttemptMs;
  const requestedTimeoutMs =
    input.attempt.maxAttemptMs === "unlimited"
      ? coordinationMaxAttemptMs!
      : (input.attempt.maxAttemptMs ?? APP_TASK_WORKFLOW_TIMEOUT_MS);
  return executeWorkflow({
    ...execution,
    handler: claim.handler,
    source: {
      projectRoot: opts.projectRoot,
      projectsRoot: opts.projectsRoot,
      persistDir: opts.persistDir,
      agentsRoot: opts.agentsRoot,
      sharedRoot: opts.sharedRoot,
    },
    descriptor: {
      id: descriptor.id,
      appDir: descriptor.appDir,
      projectDir: descriptor.projectDir,
      app: descriptor.app,
    },
    executionTimeoutMs: policyLimitMs !== undefined ? Math.min(requestedTimeoutMs, policyLimitMs) : requestedTimeoutMs,
    ...(policyLimitMs !== undefined ? { executionTimeoutLimitMs: policyLimitMs } : {}),
  });
}

type RuntimeTaskAttempt = {
  callScope: TaskCallScope;
  attempt: TaskAttempt;
  events: AppTaskEvents;
  acceptedLiveEventIds(): number[];
  close(): void;
};

/** Use the real final-change path, rolled back, so adapters share admission rules. */
function preflightTaskResult(
  input: TaskAttemptInput,
  rawResult: TaskReconcileResult,
  acceptedLiveEventIds: number[],
): { reviewAt?: number } {
  const { opts, descriptor, claim } = input;
  const config = appTaskConfig(descriptor);
  const result: TaskReconcileResult =
    rawResult.state === "waiting" && rawResult.afterSeconds !== undefined
      ? (() => {
          const { afterSeconds, ...rest } = rawResult;
          return { ...rest, reviewAt: rest.reviewAt ?? Date.now() + afterSeconds * 1000 };
        })()
      : rawResult;
  if (result.inputKeys !== undefined) readTaskChangeInputKeys(config, claim, result.inputKeys);
  if (result.state !== "converged" && result.state !== "waiting") return {};
  let resolved: { reviewAt?: number } = {};
  preflightTaskChanges({
    opts,
    descriptor,
    claim,
    changes: {
      requests: result.requests,
      conditions: result.state === "waiting" ? result.conditions : undefined,
      actions: result.actions,
      facts: result.facts,
      inputKeys: result.inputKeys,
      communication: result.state === "converged"
        ? taskResultCommunication(config, claim, result, acceptedLiveEventIds) : result.communication,
    },
    acceptedLiveEventIds,
    settle: () => {
      if (result.state === "converged")
        assertCommunicationRequestsSettled(config, claim, result.inputKeys, acceptedLiveEventIds);
      resolved = validateTaskFinalSettlement(config, claim, { ...result, acceptedLiveEventIds });
    },
  });
  return resolved;
}

/** Build the one fenced Task interface shared by every executor adapter. */
function runtimeTaskAttempt(
  input: TaskAttemptInput,
  maxAttemptMs?: number | "unlimited",
): RuntimeTaskAttempt {
  const { opts, descriptor, claim } = input;
  const task = readRuntimeTaskView(
    {
      taskStateConfig: appTaskConfig(descriptor),
    },
    claim.taskId,
  );
  if (!task || task.generation !== claim.generation) {
    throw new ResourceTaskMutationStaleError();
  }
  const events = createAppTaskEvents({
    bus: opts.bus,
    db: descriptor.resourceStore.db,
    persistDir: opts.persistDir,
    appId: descriptor.id,
    claim,
    ...(input.event ? { parentEvent: input.event as AgentEvent } : {}),
  });
  const subscriptions = new Set<() => void>();
  const acceptedLiveEventIds = new Set<number>();
  const selfPublishedEventIds = new Set<number>();
  const controller = new AbortController();
  let closed = false;
  const count = descriptor.resourceStore.db.prepare(
    "SELECT COUNT(*) AS n FROM app_task_attempts WHERE app_id = ? AND task_id = ? AND task_generation = ?",
  ).get(descriptor.id, claim.taskId, claim.generation) as { n: number };
  const callScope: TaskCallScope = {
    attemptNumber: count.n,
    reserveModelCall() {
      if (closed) throw new Error("Task attempt is closed");
      controller.signal.throwIfAborted();
      if (!descriptor.resourceStore.reserveModelCall(claim.taskId, claim.generation, claim.attemptId, MAX_ASSIGNMENT_MODEL_CALLS)) {
        const error = new ModelCallLimitExceeded(`Assignment model call limit (${MAX_ASSIGNMENT_MODEL_CALLS}) reached; supervisor approval or operator retry required`);
        controller.abort(error);
        throw error;
      }
    },
  };
  const trustedEventIds = () =>
    [...new Set([...acceptedLiveEventIds, ...selfPublishedEventIds])].sort((left, right) => left - right);
  // Finish fallible context reads before acquiring subscriptions. If preparation
  // fails, no abandoned observer remains outside the attempt cleanup boundary.
  const inputs = readTaskInputs(appTaskConfig(descriptor), claim);
  const conversationIds = [
    ...new Set(inputs.flatMap((input) => (input.communication ? [input.communication.conversationId] : []))),
  ];
  const taskReadOptions = {
    getDb: () => descriptor.resourceStore.db,
    taskStateConfig: appTaskConfig(descriptor),
    workloadSource: runtimeWorkloadSource(opts, descriptor, input.dispatch, claim.taskId),
  };
  const creator = { appId: descriptor.id, taskId: claim.taskId };
  const taskReads = {
    ...createRuntimeAppRead(taskReadOptions).tasks,
    created: async (options?: import("@may-agent/sdk/app").TaskCreatedOptions) =>
      readCreatedTasks(descriptor.resourceStore.db, creator, options),
  };
  let workload: TaskAttempt["workload"];
  if (opts.workloadFeedbackAppId === descriptor.id) {
    try { workload = readTaskWorkload(taskReadOptions, { agent: claim.agent }); }
    catch { workload = { available: false }; }
  }
  const roleSource = opts.agents ?? opts.runner;
  const attempt: TaskAttempt = {
    appId: descriptor.id,
    attemptId: claim.attemptId,
    signal: controller.signal,
    resourceVersion: claim.resourceVersion,
    ...(maxAttemptMs !== undefined ? { maxAttemptMs } : {}),
    role: roleSource?.role(claim.agent) ?? {
      agent: claim.agent,
      instructions: `Act as the selected May agent ${claim.agent}.`,
    },
    task: structuredClone(task),
    ...(workload ? { workload } : {}),
    read: {
      async communication(inputId, query) {
        if (closed) throw new Error("Task attempt is closed");
        const config = appTaskConfig(descriptor);
        const item = readTaskCommunicationInput(config, claim, inputId);
        return query
          ? readConversationContext(config.resourceStore.db, item.appId, item.conversationId!, query)
          : readAppConversationResource(config.resourceStore.db, item.appId, item.conversationId!, { limit: 40 });
      },
      contract: async (appId) => readInstalledAppContract(configuredRegistryEntries(opts), appId),
      tasks: taskReads,
    },
    ...(claim.previousAttempt ? { previousAttempt: structuredClone(claim.previousAttempt) } : {}),
    cwd: input.executionPaths.workspaceDir,
    declaredOutputPaths: [...claim.declaredOutputPaths],
    children: {
      ...(input.childContext.cancelled ? { cancelled: structuredClone(input.childContext.cancelled) } : {}),
      live: input.childContext.live.map(({ phase, ...child }) => ({
        ...structuredClone(child),
        status: phase === "converged" ? "idle" : phase,
      })),
      completed: input.childContext.completed.map((child) => ({
        ...structuredClone(child),
        status: "done" as const,
      })),
    },
    waits: structuredClone(
      readAppTaskWaitPromptContext(
        descriptor.resourceStore,
        opts.persistDir ? getDb(opts.persistDir) : null,
        claim.taskId,
      ),
    ),
    events: {
      ...readAppTaskReconciliationEvents(descriptor.resourceStore, claim),
      inputs: inputs.map(({ input: _payload, ...context }) => context),
      ...(conversationIds.length
        ? {
            communication: conversationIds.map((id) => {
              const selected = inputs.filter((input) => input.communication?.conversationId === id);
              const current = selected.filter(({ source }) => source.kind === "human").at(-1) ?? selected.at(-1)!;
              const resource = readAppConversationResource(descriptor.resourceStore.db, descriptor.id, id, {
                limit: 40,
              });
              return boundedAppRequestConversation(
                {
                  ...resource,
                  activeTurn: undefined,
                  requests: [
                    ...listConversationInputRequests(
                      descriptor.resourceStore.db,
                      descriptor.id,
                      id,
                      selected.map(({ id }) => id),
                    ),
                    ...(resource.requests ?? []).filter(
                      (request) => !selected.some((input) => input.communication?.requestIds.includes(request.id)),
                    ),
                  ],
                  messages: resource.messages
                    .filter((message) => !selected.some((input) => input.source.id === message.id))
                    .map(({ metadata, ...message }) => ({
                      ...message,
                      ...(metadata
                        ? {
                            metadata: {
                              requestId: metadata.requestId,
                              communicationId: metadata.communicationId,
                              topicId: metadata.topicId,
                              taskRefs: metadata.taskRefs,
                              followTask: metadata.followTask,
                              command: metadata.command,
                            },
                          }
                        : {}),
                    })),
                  current: {
                    messageId: current.source.id,
                    replyTo: current.communication?.inReplyTo,
                    topicId: current.communication?.topicId,
                  },
                },
              );
            }),
          }
        : {}),
    },
    resultSchema: structuredClone(appTaskAgentResultSchema) as unknown as Record<string, unknown>,
    validateResult(result) {
      if (closed) return "Task attempt is closed";
      try {
        const normalized = normalizeTaskHandlerResult(result, { type: "done", summary: "", runId: null }, {
          validateAction: descriptor.app.tasks?.validateAction,
          validateCondition: descriptor.app.tasks?.validateCondition,
        });
        if (normalized.resultRejected) return normalized.summary;
        preflightTaskResult(input, normalized as TaskReconcileResult, trustedEventIds());
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
    async apply(changes) {
      if (closed) throw new Error("Task attempt is closed");
      return applyTaskChanges({ opts, descriptor, claim, changes, acceptedLiveEventIds: trustedEventIds() });
    },
    async publish(localKey, event) {
      if (closed) throw new Error(`Task ${descriptor.id}/${claim.taskId} attempt is closed`);
      const { localKey: _embeddedLocalKey, source: _source, ...emitted } = event;
      return { eventId: events.publish(localKey, emitted as AppTaskEmission) };
    },
    async reviseTask(change) {
      if (closed) throw new Error("Task attempt is closed");
      return (await import("./app-task-runtime.js")).reviseLoadedAppTask({
        bus: opts.bus,
        binding: {
          appId: descriptor.id,
          taskId: claim.taskId,
          generation: claim.generation,
          attemptId: claim.attemptId,
        },
        change,
      });
    },
    async closeTask(change) {
      if (closed) throw new Error("Task attempt is closed");
      return (await import("./app-task-runtime.js")).closeCreatedLoadedAppTask({
        bus: opts.bus,
        binding: {
          appId: descriptor.id,
          taskId: claim.taskId,
          generation: claim.generation,
          attemptId: claim.attemptId,
        },
        change,
      });
    },
    onEvent(listener) {
      if (closed) throw new Error(`Task ${descriptor.id}/${claim.taskId} attempt is closed`);
      // Each listener receives new input once; registering two listeners
      // must not let one listener's acknowledgment hide it from the other.
      const seenEventIds = new Set(
        claim.events.map(({ event }) => Number(event.eventId)).filter((id) => Number.isSafeInteger(id) && id > 0),
      );
      const unsubscribe = events.onEvent((incoming) => {
        const eventId = Number((incoming as AgentEvent & { [EVENT_ROW_ID]?: number })[EVENT_ROW_ID]);
        if (closed || selfPublishedEventIds.has(eventId) || seenEventIds.has(eventId)) return;
        if (Number.isSafeInteger(eventId) && eventId > 0) {
          if (descriptor.resourceStore.hasTaskEvent(claim.taskId, { eventId })) {
            const pending = descriptor.resourceStore.readTrigger(claim.taskId);
            if (
              !(pending?.events ?? (pending ? [{ event: pending.event }] : [])).some(
                ({ event }) => Number(event.eventId) === eventId,
              )
            )
              return;
          }
          seenEventIds.add(eventId);
        }
        listener(readAppTaskLiveEvent(appTaskConfig(descriptor), claim.taskId, incoming), () => {
          if (closed || !Number.isSafeInteger(eventId) || eventId <= 0) return;
          acceptedLiveEventIds.add(eventId);
        });
      });
      let subscribed = true;
      const stop = () => {
        if (!subscribed) return;
        subscribed = false;
        subscriptions.delete(stop);
        unsubscribe();
      };
      subscriptions.add(stop);
      return stop;
    },
  };
  // The exact publication receipt is already known to this attempt, including
  // retry-safe returns that skip EventBus fan-out. Only valid settlement may
  // consume it. Tools and executors share the same fenced emitter boundary.
  const unsubscribePublications = subscribeAppTaskPublications(
    opts.bus,
    { appId: descriptor.id, taskId: claim.taskId, generation: claim.generation, attemptId: claim.attemptId },
    (publication, eventId) => {
      const target = readTaskEventTarget((publication as AgentEvent & { target?: unknown }).target);
      if (!closed && target?.appId === descriptor.id && target.taskId === claim.taskId)
        selfPublishedEventIds.add(eventId);
    },
  );
  const unsubscribeCancellation = events.onEvent((incoming) => {
    if (incoming.type !== "app.task.cancelled" && incoming.type !== "app.task.attempt.stopped") return;
    const cancellation =
      incoming.type === "app.task.cancelled" ? descriptor.resourceStore.readCancellation(claim.taskId) : null;
    if (incoming.type === "app.task.cancelled" && !cancellation) return;
    if (
      incoming.type === "app.task.attempt.stopped" &&
      descriptor.resourceStore.readAttempt(claim.attemptId)?.failureReason !== "owner-stopped"
    )
      return;
    const data = eventData(incoming) as Record<string, unknown>;
    if (data.attemptId !== claim.attemptId) return;
    const reason = cancellation?.reason ?? (typeof data.reason === "string" ? data.reason : "Task was cancelled");
    controller.abort(new Error(reason));
  });
  return {
    events,
    attempt,
    callScope,
    acceptedLiveEventIds: trustedEventIds,
    close() {
      if (closed) return;
      closed = true;
      unsubscribePublications();
      unsubscribeCancellation();
      for (const unsubscribe of [...subscriptions]) unsubscribe();
    },
  };
}

/**
 * Open one fenced Task surface around handler selection and execution.
 * Core owns lease renewal, live-event observation and cleanup on every exit;
 * the handler returns a proposal for the caller to settle after this closes.
 */
export async function runTaskExecutorAttempt(
  input: TaskAttemptInput & {
    execute: (
      attempt: TaskAttempt,
      events: AppTaskEvents,
      acceptedLiveEventIds: () => number[],
      callScope: TaskCallScope,
    ) => Promise<TaskCapabilityRun>;
  },
): Promise<TaskCapabilityRun> {
  let maxAttemptMs: number | "unlimited" | undefined;
  try {
    maxAttemptMs = resolveTaskMaxAttemptMs(input.descriptor, input.claim);
  } catch (error) {
    return {
      handlerResult: {
        state: "error",
        summary: `Task attempt timeout policy failed: ${error instanceof Error ? error.message : String(error)}`,
        facts: [],
        actions: [],
      },
      runId: null,
      executionFailed: true,
    };
  }
  const taskAttempt = runtimeTaskAttempt(input, maxAttemptMs);
  const leaseTimer = setInterval(
    () => {
      try {
        if (!renewAppTaskAttemptLease(appTaskConfig(input.descriptor), input.claim)) clearInterval(leaseTimer);
      } catch {
        clearInterval(leaseTimer);
      }
    },
    Math.floor(APP_TASK_ATTEMPT_LEASE_DURATION_MS / 3),
  );
  leaseTimer.unref();
  try {
    // A nested call may translate cancellation into an ordinary contribution.
    // The enclosing attempt still stops, even if the caller catches the error.
    const result = await input.execute(taskAttempt.attempt, taskAttempt.events, taskAttempt.acceptedLiveEventIds, taskAttempt.callScope);
    if (taskAttempt.attempt.signal.reason instanceof ModelCallLimitExceeded) throw taskAttempt.attempt.signal.reason;
    if (result.acceptedLiveEventIds !== undefined) return result;
    const acceptedLiveEventIds = taskAttempt.acceptedLiveEventIds();
    return acceptedLiveEventIds.length > 0 ? { ...result, acceptedLiveEventIds } : result;

  } catch (error) {
    const reason = taskAttempt.attempt.signal.reason;
    if (!(reason instanceof ModelCallLimitExceeded)) throw error;
    return {
      handlerResult: { state: "error", summary: reason.message, facts: [], actions: [] },
      runId: null,
      modelCallLimitExceeded: true,
    };
  } finally {
    clearInterval(leaseTimer);
    taskAttempt.close();
  }
}

export async function runTaskAgent(
  input: TaskHandlerInput,
  retryTask?: TaskAgentInput["retryTask"],
  approveModelCalls?: TaskAgentInput["approveModelCalls"],
): Promise<TaskCapabilityRun> {
  const { opts, descriptor, claim, ...execution } = input;
  const agentRunner = opts.agents ?? opts.runner;
  const taskAgent = claim.agent.includes("/") ? claim.agent : `${descriptor.id}/${claim.agent}`;
  if (!agentRunner?.available(taskAgent))
    return {
      handlerResult: {
        state: "error",
        summary: `Task agent ${taskAgent} is not available`,
        facts: [],
        actions: [],
      },
      runId: null,
      unavailable: true,
    };
  if (input.attempt.maxAttemptMs === "unlimited")
    return {
      handlerResult: {
        state: "error",
        summary:
          "Task agent executor requires a bounded maxAttemptMs; unlimited is only supported for ongoing native executors",
        facts: [],
        actions: [],
      },
      runId: null,
      executionFailed: true,
    };
  let preflightAcceptedLiveEventIds: number[] | undefined;
  let preflightReviewAt: number | undefined;
  const report = await agentRunner.execute({
    ...execution,
    retryTask,
    approveModelCalls,
    attempt: { ...execution.attempt, role: agentRunner.role(taskAgent) },
    priorExecution() {
      const prior = descriptor.resourceStore.lastSessionAttempt(claim.taskId, claim.attemptId);
      if (!prior) return;
      const live = (prior.acceptedResult?.acceptedLiveEventIds ?? []).flatMap(eventId => {
        const event = loadPersistedEvent(descriptor.resourceStore.db, eventId, opts.persistDir);
        return event ? [{ observedAt: prior.startedAt, event: { ...event } }] : [];
      });
      return {
        sessions: attemptSessionIds(prior),
        attemptId: prior.metadata.id,
        running: prior.state === "running",
        assignedKeys: taskInputAdmissionKeys([...(prior.events ?? []), ...live], prior.continuedInputKeys),
      };
    },
    executionTimeoutMs: input.attempt.maxAttemptMs ?? APP_TASK_AGENT_TIMEOUT_MS,
    descriptor: {
      id: descriptor.id,
      appDir: descriptor.appDir,
      projectDir: descriptor.projectDir,
      app: descriptor.app,
    },
    dependencies: appDependencyCatalog(configuredRegistryEntries(opts)),
    validateResult(result) {
      try {
        const acceptedLiveEventIds = execution.acceptedLiveEventIds();
        const resolved = preflightTaskResult(input, result, acceptedLiveEventIds);
        if (result.state === "converged" || result.state === "waiting") {
          preflightAcceptedLiveEventIds = acceptedLiveEventIds;
          preflightReviewAt = resolved.reviewAt;
        }
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
    sessionStarted: (id) => {
      recordAppTaskAttemptSession(appTaskConfig(descriptor), claim, id);
    },
  });
  const settled = report.handlerResult.state === "converged" || report.handlerResult.state === "waiting";
  return {
    ...report,
    ...(settled && preflightAcceptedLiveEventIds !== undefined
      ? { acceptedLiveEventIds: preflightAcceptedLiveEventIds }
      : {}),
    ...(preflightReviewAt !== undefined && report.handlerResult.state === "waiting" && report.handlerResult.reviewAt === undefined
      ? { handlerResult: { ...report.handlerResult, reviewAt: preflightReviewAt } }
      : {}),
  };
}

export async function runRegisteredTaskExecutor(
  input: TaskHandlerInput & {
    name: TaskExecutorName;
    execute: TaskExecutor;
  },
): Promise<TaskCapabilityRun> {
  const runId = `executor:${input.name}:${input.claim.attemptId}`;
  try {
    const result = await input.execute(input.attempt);
    return {
      handlerResult: normalizeTaskHandlerResult(
        result,
        { type: "done", summary: `${input.name} executor completed`, runId },
        {
          validateAction: input.descriptor.app.tasks?.validateAction,
          validateCondition: input.descriptor.app.tasks?.validateCondition,
        },
      ),
      runId,
    };
  } catch (error) {
    if (error instanceof ExecutionDeferredError) throw error;
    return {
      handlerResult: {
        state: "error",
        summary: `${input.name} executor failed: ${error instanceof Error ? error.message : String(error)}`,
        facts: [],
        actions: [],
      },
      runId,
      executionFailed: true,
    };
  }
}
