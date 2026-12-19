import type { Condition } from "./task.js";

/** App-owned source semantics; the Host supplies demand, identity and delivery. */
export type ResourceObservation = Record<string, unknown> & {
  /** Provider-owned identity for meaningful state. When absent, the Host fingerprints the complete observation. */
  fingerprint?: string;
  /** The resource reached a terminal state; the Host delivers this fact before retiring continuous watches. */
  closed?: boolean;
};

export type ResourceObserver = {
  id: string;
  type: string;
  description: string;
  /** Optional concise resource syntax shown in 1-line `AvailableWatchers` briefs. */
  resourceFormat?: string;
  /** Optional 1-line summary shown in `AvailableWatchers` briefs. */
  summary?: string;
  intervalMs: number;
  timeoutMs: number;
  /** Return provider fields unchanged in meaning; `resource` is reserved for Host correlation. */
  inspect(resource: string, context: { signal: AbortSignal }): Promise<ResourceObservation>;
};

export type ObservationContract = Omit<ResourceObserver, "inspect"> & { appId: string };
export type ObservationInterest = {
  observerId: string;
  id: string;
  resource: string;
  expected: Record<string, unknown>;
  /** Defaults to one-shot for compatibility. */
  mode?: "one-shot" | "continuous";
};

/** Current runtime evidence, not proof that a Task consumed the observation. */
export type ObserverHealth = {
  id: string;
  intervalMs: number;
  available: boolean;
  running: boolean;
  lastStartedAt?: number;
  lastCompletedAt?: number;
  lastError?: string;
  /** Bounded recent resource reads; absence means unknown, not healthy. */
  resources?: Array<{ resource: string; checkedAt: number; lastSuccessAt?: number; error?: string }>;
};

export function defineObserver(definition: ResourceObserver): ResourceObserver {
  return definition;
}

/** Construct a fresh resource read. An explicit timestamp expectation overrides
 * the construction-time boundary; source measurement freshness stays caller-owned. */
export function observationCondition(capability: ObservationContract, interest: ObservationInterest): Condition {
  if (interest.observerId !== capability.id) throw new Error("Observation capability does not match observerId");
  if (!interest.id?.trim() || !interest.resource?.trim()) throw new Error("Observation requires id and resource");
  if (!interest.expected || typeof interest.expected !== "object" || Array.isArray(interest.expected))
    throw new Error("Observation requires an expectation object");
  if ("reviewAfterMs" in interest) throw new Error("reviewAfterMs is retired; use Task reviewAt");
  return {
    id: interest.id,
    type: capability.type,
    subject: `resource:${interest.resource}`,
    expected: {
      timestamp: { gte: Date.now() },
      ...interest.expected,
      source: `app:${capability.appId}:observer:${capability.id}`,
    },
    ...(interest.mode && interest.mode !== "one-shot" ? { mode: interest.mode } : {}),
    owner: `app:${capability.appId}`,
  };
}
