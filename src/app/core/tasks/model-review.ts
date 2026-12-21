import { stateTransaction } from "../../../lib/db/transaction.js";
import { ResourceTaskMutationStaleError, type AppTaskContext } from "./app-task-store.js";
import { recordModelReview, retryFailedAppTask } from "./app-task-reconciler.js";

export type ModelReview = {
  agent?: string;
  decide(agent: string, evidence: {
    appId: string; taskId: string; generation: number; outcome: string;
    acceptance: string[]; facts: string[]; stop: string;
  }): Promise<{ allowed: boolean; reason: string; sessionId: string }>;
  notify(appId: string, taskId: string, attemptId: string, notice: string): void;
};

/** Runs in the controller's existing slot, never in the exhausted execution. */
export async function reviewModelStop(config: AppTaskContext, taskId: string, review: ModelReview): Promise<boolean> {
  const store = config.resourceStore;
  const { appId } = store;
  const current = store.readTask(taskId);
  const pending = current?.status.modelReview;
  if (!pending || pending.notified || current.status.phase !== "attention" ||
      store.isCancelled(taskId) || store.projectLifecycle() !== "active") return false;
  const { attemptId } = pending;
  const attempt = store.readAttempt(attemptId);
  if (attempt?.failureReason !== "ModelCallLimitExceeded" || attempt.taskId !== taskId ||
      current.status.retryExhausted?.attemptId !== attemptId) return false;
  let notice = pending.notice;
  if (!notice) {
    const agent = review.agent;
    let reason = "No independent supervisor is available.";
    if (pending.reviewing) {
      reason = "The previous review was interrupted.";
    } else if (agent && !agent.startsWith(`${appId}/`) && agent !== attempt.owner &&
        attempt.taskGeneration === current.metadata.generation) {
      const target = recordModelReview(config, taskId, attemptId, { reviewing: true });
      if (!target) return false;
      const { generation, resourceVersion } = target.metadata;
      let decision;
      try {
        decision = await review.decide(agent, {
          appId, taskId, generation, outcome: target.spec.outcome, acceptance: target.spec.acceptance,
          facts: target.status.facts ?? [], stop: attempt.summary ?? "Model call limit reached",
        });
      } catch (error) {
        console.error(`[model-review] ${appId}/${taskId}: ${String(error)}`);
        reason = "The supervisor could not complete the review.";
      }
      if (decision) {
        const result = stateTransaction(store.db, () => {
          const latest = store.readTask(taskId);
          const stopped = store.readAttempt(attemptId);
          if (!latest || !stopped || stopped.taskId !== taskId || stopped.taskGeneration !== generation ||
              stopped.failureReason !== "ModelCallLimitExceeded" || stopped.modelDecision) return;
          const stale = latest.metadata.resourceVersion !== resourceVersion ||
            store.isCancelled(taskId) || store.projectLifecycle() !== "active";
          const outcome = stale ? "stale" : decision.allowed ? "resumed" : "declined";
          stopped.modelDecision = { agent, ...decision, outcome };
          stopped.metadata.resourceVersion++;
          if (!store.commit({
            fences: [{ taskId, resourceVersion: latest.metadata.resourceVersion }], attempts: [stopped],
          })) throw new ResourceTaskMutationStaleError();
          if (outcome === "resumed") {
            retryFailedAppTask(config, {
              appId, taskId, expectedGeneration: generation, expectedResourceVersion: resourceVersion,
              controlKey: `model-review:${JSON.stringify([appId, taskId, generation, attemptId])}`,
              modelApproval: { agent, attemptId, sessionId: decision.sessionId, reason: decision.reason },
            });
            return true;
          }
          const detail = stale ? "The assignment changed during review."
            : `The supervisor declined another block: ${decision.reason}`;
          const message = `Paused at the model call limit. ${detail} Operator review required.`;
          if (recordModelReview(config, taskId, attemptId, { notice: message })) return message;
        });
        if (result === true) return true;
        if (!result) return false;
        notice = result;
      }
    }
    if (!notice) {
      notice = `Paused at the model call limit. ${reason} Operator review required.`;
      if (!recordModelReview(config, taskId, attemptId, { notice })) return false;
    }
  }
  review.notify(appId, taskId, attemptId, notice);
  recordModelReview(config, taskId, attemptId, { notice, notified: true });
  return false;
}
