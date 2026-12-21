import type { TaskAcceptanceBasis } from "@may-agent/sdk/app";
import {
  admitTaskReconcileResult as admitAppTaskHandlerResult,
  type TaskAction as AppTaskAction,
  type Condition as AppTaskConditionSpec,
  type TaskVerifier as AppTaskVerifier,
  type TaskAppRequest,
  type TaskCommunication,
  type TaskCondition,
} from "@may-agent/sdk/app";
import type { AppTaskClaim } from "./app-task-reconciler.js";
import type { PreparedTaskWorkspace } from "./workspace.js";

export type TaskCapabilityRun = {
  handlerResult: NormalizedTaskHandlerResult;
  runId: string | null;
  /** Live Task events incorporated into this attempt's candidate result. */
  acceptedLiveEventIds?: number[];
  verifier?: { name: string; sourcePath: string; verify: AppTaskVerifier };
  unavailable?: boolean;
  executionFailed?: boolean;
  modelRateLimited?: true;
  modelCallLimitExceeded?: true;
  /** The workflow reported a blocker; retain its diagnosis for the next reconciliation. */
  handlerBlocked?: true;
  /** Host provenance: a Task-blind public run explicitly returned done. */
  hostCompletion?: "finite-done";
  workspacePreparationFailed?: "WorkspacePreparationFailed" | "UnsafeTaskWorkspace";
  workspaceFinalizationFailed?: boolean;
  settlementFailed?: boolean;
};

/** Execution is over; retry only the fenced effects, never the executor. */
export type PendingTaskSettlement = {
  claim: Omit<AppTaskClaim, "settlement">;
  report: Pick<TaskCapabilityRun, "handlerResult" | "runId" | "acceptedLiveEventIds" | "hostCompletion">;
  acceptanceBasis: TaskAcceptanceBasis;
  workspace?: PreparedTaskWorkspace;
};

export type NormalizedTaskHandlerResult = {
  /** `error` is an attempt/runtime outcome, never a valid handler decision. */
  state: "converged" | "waiting" | "incomplete" | "error";
  /** A rejected contract needs correction, not a transport retry. Host-only. */
  resultRejected?: true;
  inputKeys?: string[];
  summary: string;
  response?: string;
  report?: true;
  continue?: true;
  result?: Record<string, unknown>;
  reviewAt?: number;
  facts: string[];
  actions: AppTaskAction[];
  conditions?: TaskCondition[];
  requests?: TaskAppRequest[];
  communication?: TaskCommunication[];
};

export function normalizeTaskHandlerResult(
  output: unknown,
  fallback: { type: "done" | "blocked"; summary: string; runId: string | null },
  options: {
    validateAction?: (action: AppTaskAction) => string | null;
    validateCondition?: (condition: AppTaskConditionSpec) => string | null;
  } = {},
): NormalizedTaskHandlerResult {
  if (output === undefined && fallback.type === "blocked") {
    return {
      state: "error",
      summary: fallback.summary,
      facts: fallback.runId ? [`workflow-run:${fallback.runId}`] : [],
      actions: [],
    };
  }
  const admission = admitAppTaskHandlerResult(output);
  if (!admission.ok) {
    return {
      state: "error",
      resultRejected: true,
      summary: `Handler result was rejected: ${admission.error}`,
      facts: fallback.runId ? [`workflow-run:${fallback.runId}`] : [],
      actions: [],
    };
  }
  const actions = admission.result.actions ?? [];
  if (options.validateAction) {
    for (let index = 0; index < actions.length; index += 1) {
      const problem = options.validateAction(actions[index]!);
      if (problem) {
        return {
          state: "error",
          resultRejected: true,
          summary: `Handler result was rejected: actions[${index}] ${problem}`,
          facts: fallback.runId ? [`workflow-run:${fallback.runId}`] : [],
          actions: [],
        };
      }
    }
  }
  const conditions = admission.result.conditions ?? [];
  if (options.validateCondition) {
    for (let index = 0; index < conditions.length; index += 1) {
      const condition = conditions[index]!;
      // Host-owned request and observer-shorthand Conditions validate after resolution in task-changes.
      if ("requestId" in condition || "watch" in condition) continue;
      const problem = options.validateCondition(condition);
      if (problem) {
        return {
          state: "error",
          resultRejected: true,
          summary: `Handler result was rejected: conditions[${index}] ${problem}`,
          facts: fallback.runId ? [`workflow-run:${fallback.runId}`] : [],
          actions: [],
        };
      }
    }
  }
  if (admission.result.state === "waiting" && admission.result.afterSeconds !== undefined) {
    const { afterSeconds, ...rest } = admission.result;
    return {
      ...rest,
      reviewAt: rest.reviewAt ?? Date.now() + afterSeconds * 1000,
      actions,
    };
  }
  return {
    ...admission.result,
    actions,
  };
}
