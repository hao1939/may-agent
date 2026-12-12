/**
 * Optional pre-turn decision router powered by a prefill-only System One model
 * (POST $KEV_BASE_URL, e.g. Kev-4B /v1/systemone). Gracefully no-ops if unset or unavailable.
 */

export type DecisionRouteResult = {
  modelTier: "fast" | "coding" | null;
  playbookHint: string | null;
  confidence: number;
};

type SystemOneAnswer = {
  choice?: string;
  confidence?: number;
  probabilities?: Record<string, number>;
};

type SystemOneResponse = {
  answers?: Record<string, SystemOneAnswer>;
};

const PLAYBOOK_PATHS: Record<string, string> = {
  task_execution: "projects/alex.app/docs/2b-manual/task-execution-guide/SKILL.md",
  may_playbook: "projects/may.app/agents/may/knowledge/operating-playbook.md",
  common_sense: "shared/knowledge/common-sense-reference.md",
};

const DEFAULT_CONFIDENCE_THRESHOLD = 0.75;
const DEFAULT_TIMEOUT_MS = 3_000;

export async function routeTaskWithDecisionModel(
  stateText: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<DecisionRouteResult | null> {
  const baseUrl = env.KEV_BASE_URL?.trim();
  if (!baseUrl) return null;

  const model = env.KEV_MODEL?.trim() || "kev";
  const threshold = Number(env.KEV_CONFIDENCE_THRESHOLD) || DEFAULT_CONFIDENCE_THRESHOLD;
  const timeoutMs = Number(env.KEV_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;

  try {
    const res = await fetchImpl(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        model,
        state: stateText.slice(0, 4_000),
        questions: {
          model_tier: {
            type: "choice",
            instructions: "Classify the model capability tier needed for this agent turn.",
            criteria: {
              fast: "Simple status check, short acknowledgment, formatting, or single-step lookup",
              coding: "Multi-step reasoning, code changes, investigation, planning, or complex synthesis",
            },
          },
          playbook: {
            type: "choice",
            instructions: "Which reference playbook is most relevant for this turn?",
            criteria: {
              none: "No special reference playbook needed beyond core L0 instructions",
              task_execution: "Managing Task Conditions, escalations, recovery, or repair feedback",
              may_playbook: "May deputy authority, PR ownership, hygiene review, or Telegram decision cards",
              common_sense: "Git worktree rules, database schema footguns, or repository conventions",
            },
          },
        },
      }),
    });

    if (!res.ok) return null;
    const data = (await res.json()) as SystemOneResponse;
    const tierAns = data.answers?.model_tier;
    const pbAns = data.answers?.playbook;

    const tierConf = tierAns?.confidence ?? 0;
    const pbConf = pbAns?.confidence ?? 0;
    const modelTier =
      tierConf >= threshold && (tierAns?.choice === "fast" || tierAns?.choice === "coding")
        ? tierAns.choice
        : null;
    const playbookHint =
      pbConf >= threshold && pbAns?.choice && PLAYBOOK_PATHS[pbAns.choice]
        ? PLAYBOOK_PATHS[pbAns.choice]
        : null;

    return {
      modelTier,
      playbookHint,
      confidence: Math.max(tierConf, pbConf),
    };
  } catch {
    return null;
  }
}
