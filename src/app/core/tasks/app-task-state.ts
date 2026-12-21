import { isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ProcessInstance } from "../../../lib/process-identity.js";
import type { PendingTaskSettlement } from "./result.js";
import type { TaskChangeReceipt, TaskView } from "@may-agent/sdk/app";
import type { Condition, ResourceCreator, TaskAcceptanceBasis, TaskAttempt, TaskIntent } from "@may-agent/sdk/app";

export const CONDITION_RECOVERY_INTERVAL_MS = 300_000;

export type AppTaskTriggerEvent = {
  event: Record<string, unknown>;
  observedAt: string;
};

/** Return correlation for admitted input; eligibility stays with existing waits and Events. */
export type AppTaskInputWait = {
  taskGeneration: number;
  /** Useful work remains on this input, independently of its waits and deadlines. */
  pending?: true;
  /** Exact associated waits, independent of useful work and review timing. */
  conditions: Array<{ id: string; generation: number }>;
  /** Exact input reconsideration deadline; elapsed time does not answer the input. */
  reviewAt?: number;
};

/** Host-private persisted Condition state. */
export type AppTaskCondition = {
  metadata: {
    id: string;
    generation: number;
    resourceVersion: number;
  };
  /** Historical rows may predate required owner and recovery-checkpoint admission. */
  spec: Omit<Condition, "id">;
  status: {
    observedGeneration: number;
    state: "unknown" | "false" | "true";
    /** When the current Condition specification first began waiting. */
    createdAt?: string;
    observed?: unknown;
    /** Last continuous resource fingerprint delivered to each linked Task. */
    deliveredFingerprints?: Record<string, unknown>;
    /** Independently observed caller feedback; progress does not resolve a failure. */
    reports?: Partial<Record<"progress" | "failure" | "unknown", Record<string, unknown>>>;
    observedAt?: string;
    facts?: string[];
  };
};

/** Observed Git workspace lineage for one task attempt; never desired spec. */
export type AppTaskWorkspace = {
  kind: "task-worktree";
  path: string;
  baseRef: string;
  baseCommit: string;
  branch: string;
  headCommit: string;
  /** Released workspaces are no longer reusable, even if physical cleanup is pending. */
  released?: true;
  /** Checkout/branch observation; even `removed` may still need private-ref cleanup. */
  disposition: "active" | "retained-for-recovery" | "branch-retained" | "removed";
  /** Bounded Git status observation. It identifies dirtiness, not the exact file contents. */
  dirtyObservation?: {
    observedAt: string;
    status: string;
    truncated: boolean;
  };
  cleanupError?: string;
};

export type AppTaskResource = {
  metadata: {
    id: string;
    /** Absent only on historical resources; no worker gains authority from missing provenance. */
    creator?: ResourceCreator;
    generation: number;
    resourceVersion: number;
    /** Durable pre-reopen events cannot become fresh work in the new generation. */
    reopenedAfterEventId?: number;
  };
  /** Persisted spelling remains stable; public authoring uses agent. */
  spec: Omit<TaskIntent, "id"> & { owner?: string };
  status: {
    observedGeneration: number;
    phase: "pending" | "running" | "converged" | "waiting" | "attention";
    /** Trusted Host origin used only for capacity scheduling. */
    lane?: "human" | "normal";
    currentAttemptId?: string;
    /** Exact attempt that produced the accepted summary/result observation. */
    observedAttemptId?: string;
    /** Exact workspace record; execution history and wall-clock order are not ownership. */
    workspaceAttemptId?: string;
    /** Consecutive unsuccessful attempts; accepted incomplete results still count. */
    executionFailures?: number;
    /** Exact last failure in this sequence; null records an empty/reset sequence, absent means legacy. */
    executionFailureAttemptId?: string | null;
    /** Consecutive upstream LLM 429 cooldown deferrals; paced independently of executionFailures. */
    rateLimitDeferrals?: number;
    /** Cheap pre-claim checks have their own backoff and do not spend an attempt. */
    admissionFailures?: number;
    /** Resource admission facts; this is neither failure nor a new lifecycle phase. */
    workspaceConstraint?: import("./workspace.js").TaskWorkspaceConstraint;
    /** Stops automatic execution, independently of unfinished input and Conditions. */
    retryExhausted?: AppTaskRetryExhaustion;
    /** Pending supervisor decision or undelivered human notice for this exact stop. */
    modelReview?: { attemptId: string; reviewing?: true; notice?: string; notified?: true };
    /** Earliest next attempt after execution failure; ordinary wakes do not waive it. */
    executionRetryAt?: number;
    /** Absolute Task reconsideration deadline; elapsed time only makes another attempt eligible. */
    reviewAt?: number;
    /** A new human admission permits one fresh claim; that claim consumes the opportunity. */
    freshHumanInput?: true;
    summary?: string;
    response?: string;
    result?: Record<string, unknown>;
    facts?: string[];
    conditionIds?: string[];
    inputWaits?: Record<string, AppTaskInputWait>;
    updatedAt: string;
  };
};

/** Earliest accepted review deadline, including an independently retained input. */
export function taskReviewAt(resource: AppTaskResource): number | null {
  if (resource.status.phase !== "waiting") return null;
  const deadlines = [resource.status.reviewAt,
    ...Object.values(resource.status.inputWaits ?? {}).map(wait => wait.reviewAt)]
    .filter((value): value is number => Number.isSafeInteger(value) && Number(value) > 0);
  return deadlines.length ? Math.min(...deadlines) : null;
}

export type AppTaskRetryExhaustion = NonNullable<TaskView["retryExhausted"]>;

/** A fresh human admission permits one claim, without erasing the failed episode. */
export function taskExecutionRetryExhausted(resource: AppTaskResource): boolean {
  return Boolean(resource.status.retryExhausted) && (!resource.status.freshHumanInput || !!resource.status.modelReview);
}

/** Cheap admission and delivery recovery retains its quick transient retry. */
export function taskAdmissionRetryDelay(failures: number): number {
  return Math.min(60 * 60_000, 250 * 2 ** Math.min(14, Math.max(0, failures - 1)));
}

/** Expensive attempts wait 30s, 60s, then double up to one hour within the allowance. */
export function taskExecutionRetryDelay(failures: number): number {
  return Math.min(60 * 60_000, 30_000 * 2 ** Math.min(7, Math.max(0, failures - 1)));
}

export const MODEL_RATE_LIMITED_REASON = "ModelRateLimited";
const RATE_LIMIT_DELAYS_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000] as const;
const MODEL_RATE_LIMIT_RE =
  /(?<![a-z0-9])429(?![a-z0-9])|\bRateLimitError\b|\bthrottling_error\b|\btoo\s+many\s+requests\b|\brate[-_\s]?limit(?:ed|[-_\s]+(?:exceeded|error|reached))\b|\bexceeded\s+(?:its|your|the)\s+rate\s+limit\b/i;
const AUTH_OR_FORBIDDEN_STATUS_RE =
  /(?:^|(?:\b(?:http|status(?:\s+code)?|api\s+error|error)\s*\(?))(?:401|403)(?:\)?(?=\D|$))|\bunauthorized\b|\bforbidden\b/i;

export function isModelRateLimitError(errorMessage: string | undefined | null): boolean {
  return Boolean(
    errorMessage &&
      !AUTH_OR_FORBIDDEN_STATUS_RE.test(errorMessage) &&
      isRetryableAssistantError({ stopReason: "error", errorMessage } as AssistantMessage) &&
      MODEL_RATE_LIMIT_RE.test(errorMessage),
  );
}

export function taskRateLimitRetryDelay(deferrals: number): number {
  return RATE_LIMIT_DELAYS_MS[Math.min(RATE_LIMIT_DELAYS_MS.length - 1, Math.max(0, deferrals - 1))]!;
}

export function pendingTaskExecutionRetryAt(resource: AppTaskResource, now = Date.now()): number | undefined {
  const at = resource.status.executionRetryAt;
  return typeof at === "number" && Number.isFinite(at) && at > now
    ? at : undefined;
}

export type AppTaskAttemptLease = {
  id: string;
  version: number;
  lastActivityAt: string;
  expiresAt: string;
  runtimeId: string;
  /** Exact OS process instance owning this attempt; cross-process recovery cannot preempt a live owner. */
  ownerProcess?: ProcessInstance;
  /** Present after the attempt starts its first child Agent session. */
  sessionId?: string;
};

export type AppTaskAttempt = {
  metadata: {
    id: string;
    resourceVersion: number;
  };
  /** The executor exited; only these exact effects await settlement. */
  pendingSettlement?: PendingTaskSettlement;
  taskId: string;
  taskGeneration: number;
  specHash: string;
  owner: string;
  handler: string;
  /** Historical automatic fallback from older Hosts; evidence, never routing authority. */
  failoverFromAttemptId?: string;
  runtimeId: string;
  state: "running" | "completed" | "failed" | "interrupted";
  reason: string;
  /** Applied change receipts survive failed attempts; keyed by canonical change identity. */
  changeReceipts?: Record<string, TaskChangeReceipt>;
  /** Ordered event batch presented to this attempt. */
  events?: AppTaskTriggerEvent[];
  /** More linked events remained pending when this attempt was claimed. */
  eventsTruncated?: boolean;
  /** Earlier outstanding input selected for this assignment from current work, wait and timer facts. */
  continuedInputKeys?: string[];
  /** Accepted facts from this exact attempt; later cycles do not replace it. */
  acceptedResult?: {
    state: "converged" | "waiting" | "incomplete";
    /** Absolute reconsideration deadline for a waiting result; not an external fact. */
    reviewAt?: number;
    continue?: true;
    report?: true;
    summary: string;
    response?: string;
    result?: Record<string, unknown>;
    facts: string[];
    /** Historical maintained outcomes did not retain the acceptance method. */
    acceptanceBasis?: TaskAcceptanceBasis;
    /** Additional durable input actually incorporated after the initial batch. */
    acceptedLiveEventIds?: number[];
    inputKeys?: string[];
  };
  /** Legacy/synthetic trigger retained only when no durable event batch exists. */
  trigger?: Record<string, unknown>;
  startedAt: string;
  finishedAt?: string;
  summary?: string;
  failureReason?: string;
  /** The supervisor's decision and its disposition belong to this stop, not the next attempt. */
  modelDecision?: {
    agent: string;
    sessionId: string;
    reason: string;
    allowed: boolean;
    outcome: "resumed" | "declined" | "stale";
  };
  /** Immutable evidence of reaching the App's automatic execution limit. */
  retryExhausted?: AppTaskRetryExhaustion;
  /** Retained separately from acceptance so recovery can reuse execution evidence. */
  unacceptedResult?: NonNullable<TaskAttempt["previousAttempt"]>["unacceptedResult"];
  sessionId?: string;
  /** Every session launched under this attempt (primary + helpers) for crash cleanup. */
  sessionIds?: string[];
  lease?: AppTaskAttemptLease;
  workspace?: AppTaskWorkspace;
};

/** Immutable closure facts; historical records represent cancellation. */
export type AppTaskCancellation = {
  kind?: "closed" | "cancelled";
  /** Optional exact outcome consumed by the App's close-after-result convention. */
  acceptedResultAttemptId?: string;
  appId: string;
  taskId: string;
  generation: number;
  resourceVersion: number;
  outcome: string;
  reason: string;
  summary: string;
  cancelledAt: string;
  decidedBy?:
    | { kind: "human" }
    | { kind: "app"; agent: string; attemptId: string }
    | { kind: "app-policy" }
    | { kind: "host-execution" }
    | { kind: "creator"; creator: ResourceCreator };
  response?: string;
  result?: Record<string, unknown>;
  facts?: string[];
};

export type AppTaskTrigger = {
  taskId: string;
  taskGeneration: number;
  resourceVersion: number;
  /** Ordered events not yet included in an accepted reconciliation result. */
  events?: AppTaskTriggerEvent[];
  /** Compatibility projection for state written before event batches. */
  event: Record<string, unknown>;
  observedAt: string;
};

export function pendingTaskWorkspaceConstraint(resource: AppTaskResource) {
  const constraint = resource.status.workspaceConstraint;
  return constraint?.generation === resource.metadata.generation ? constraint : undefined;
}

export type AppTaskAcceptanceBasis = TaskAcceptanceBasis;

/** The reopen transaction fences durable facts already present before the new generation. */
export function taskEventPredatesReopening(
  resource: AppTaskResource | undefined,
  event: Record<string, unknown> | undefined,
): boolean {
  const fence = resource?.metadata.reopenedAfterEventId;
  return fence !== undefined && typeof event?.eventId === "number" && event.eventId <= fence;
}

export function attemptSessionIds(attempt: Pick<AppTaskAttempt, "sessionId" | "sessionIds"> | null | undefined): string[] {
  if (!attempt) return [];
  return [...new Set([...(attempt.sessionIds ?? []), ...(attempt.sessionId ? [attempt.sessionId] : [])])];
}
