import type { AppObserver, AppTaskPolicy, ResourceObserver, TaskAttempt } from "@may-agent/sdk/app";
import {
  admitTaskResultForSchema,
  taskAgentResultSchema as appTaskAgentResultSchema,
} from "@may-agent/sdk/app";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { createFinishTool, DEFAULT_DIRECT_TOOL_NAMES, extractFinishParams } from "@may-agent/sdk/runtime";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { executionTranscript, readSessionBashProcessGroups, readSessionMeta, transcriptMessage, type PiSessionStart } from "../../../lib/persistence.js";
import { hasLiveSessionExecution } from "../../../lib/session-cleanup.js";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { resolvedExecutionRecipient } from "../../../lib/execution-recipient.js";
import type { SubagentManager } from "../../../lib/manager.js";
import type { SubagentDefinition } from "@may-agent/sdk/runtime";
import { childEventTrace } from "../../core/events/bus.js";
import { createTaskDecisionContext, managedTaskAssignment } from "../../../lib/task-decision-context.js";
import type { TaskAgentInput, TaskAgentRunner } from "../../core/tasks/execution.js";
import { normalizeTaskHandlerResult, type TaskCapabilityRun } from "../../core/tasks/result.js";
import { isModelRateLimitError } from "../../core/tasks/app-task-state.js";
import { APP_TASK_RECOVERY_OWNER } from "../../core/tasks/session-binding.js";
import { localAgentDir } from "../discovery/local-agents.js";
import { captureAgentDefinitions } from "./agent-definitions.js";
import { translateHostedBlockedContribution } from "./hosted-result-settlement.js";
import {
  applyCanonicalAgentResidueCleanup,
  beginCanonicalAgentResidueGuard,
  planCanonicalAgentResidueCleanup,
  rejectConvergedDirectAgentResidue,
} from "./agent-workspace.js";
import { taskExecutionContext } from "./task-context.js";

function firstNonEmptyString(...values: unknown[]): string | null {
  for (const v of values) if (typeof v === "string" && v.trim()) return v.trim();
  return null;
}

function capturedAgentDefinition(
  definitions: ReadonlyMap<string, SubagentDefinition> | undefined,
  agent: string,
): SubagentDefinition | undefined {
  const exact = definitions?.get(agent);
  if (exact) return exact;
  const matches = definitions ? [...definitions.values()].filter((definition) => definition.name === agent) : [];
  return matches.length === 1 ? matches[0] : undefined;
}

export function createTaskAgentRunner(
  input: {
    manager: SubagentManager;
    registerLocalAgent?: (agent: string, appDir: string, agentDir?: string) => Promise<boolean>;
  },
  definitions?: ReadonlyMap<string, SubagentDefinition>,
): TaskAgentRunner {
  return {
    ...({ persistDir: input.manager.registryStore?.persistDir } as Record<string, unknown>),
    available: (agent) => (definitions ? capturedAgentDefinition(definitions, agent) !== undefined : input.manager.hasAgent(agent)),
    executionRecipient: (agent) => {
      const definition = definitions ? capturedAgentDefinition(definitions, agent) : input.manager.getAgentDefinition(agent);
      return definition ? resolvedExecutionRecipient(definition) : null;
    },
    async prepare({ source, appId, appDir, agent }) {
      const executor = agent.includes("/") ? agent : `${appId}/${agent}`;
      if (input.manager.hasAgent(executor)) return true;
      const localName = agent.includes("/") ? agent.slice(agent.indexOf("/") + 1) : agent;
      const dir = localAgentDir(join(source.projectsRoot, basename(appDir)), localName);
      if (input.registerLocalAgent) await input.registerLocalAgent(localName, appDir, dir);
      return input.manager.hasAgent(executor);
    },
    role: (agent) => taskAttemptRole(definitions, agent),
    execute: (attempt) => executeTaskAgent(attempt, input.manager, definitions),
    snapshot: () => createTaskAgentRunner(input, captureAgentDefinitions(input.manager) ?? definitions),
  };
}

const MAX_TASK_ROLE_INSTRUCTIONS_BYTES = 48 * 1024;

function taskAttemptRole(
  definitions: ReadonlyMap<string, SubagentDefinition> | undefined,
  agent: string,
): TaskAttempt["role"] {
  const definition = capturedAgentDefinition(definitions, agent);
  let instructions = definition?.systemPrompt?.trim() ?? "";
  const identityPath = definition?.agentDir ? join(definition.agentDir, "AGENTS.md") : "";
  if (!instructions && identityPath && existsSync(identityPath)) {
    instructions = readFileSync(identityPath, "utf8").trim();
  }
  if (!instructions) instructions = `Act as the selected May agent ${agent}.`;
  if (Buffer.byteLength(instructions) > MAX_TASK_ROLE_INSTRUCTIONS_BYTES) {
    instructions = `${instructions.slice(0, MAX_TASK_ROLE_INSTRUCTIONS_BYTES)}\n\n[Selected agent instructions truncated by Runtime.]`;
  }
  return { agent, instructions };
}

export const MIN_SOFT_DEADLINE_ATTEMPT_MS = 2_000;
const MAX_SOFT_DEADLINE_LEAD_MS = 2 * 60_000;

export function computeSoftDeadlineTiming(
  executionTimeoutMs: number,
): { delayMs: number; remainingMs: number } | null {
  if (!Number.isFinite(executionTimeoutMs) || executionTimeoutMs < MIN_SOFT_DEADLINE_ATTEMPT_MS) {
    return null;
  }
  const remainingMs = Math.min(MAX_SOFT_DEADLINE_LEAD_MS, Math.max(500, Math.floor(executionTimeoutMs * 0.25)));
  return { delayMs: Math.max(100, executionTimeoutMs - remainingMs), remainingMs };
}

export function formatSoftDeadlineWatcherNotice(remainingMs: number): string {
  const label =
    remainingMs >= 60_000
      ? `~${Math.max(1, Math.round(remainingMs / 60_000))}m`
      : `~${Math.max(1, Math.round(remainingMs / 1_000))}s`;
  return `[Watcher Notice: Attempt Deadline Approaching] ${label} remaining before hard timeout. If your outcome is already verified, converge now; otherwise stop starting new work and checkpoint via reconcile({ state: "waiting", continue: true, summary, facts, result }) so the next attempt resumes cleanly.`;
}

function formatAvailableWatchersLine(observers: ReadonlyArray<AppObserver | ResourceObserver> | undefined): string {
  const resourceObservers = (observers ?? []).filter(
    (obs): obs is ResourceObserver => typeof (obs as ResourceObserver).inspect === "function",
  );
  if (!resourceObservers.length) return "";
  const items = resourceObservers.map((obs) => {
    const fmt = obs.resourceFormat?.trim() || "<resource>";
    const firstSentence = (obs.summary?.trim() || obs.description.trim().split(/(?<=\.)\s+/)[0] || obs.id).slice(0, 140);
    return `${obs.id} ("${fmt}" — ${firstSentence})`;
  });
  return ` AvailableWatchers (\`conditions: [{ watch, resource }]\`): ${items.join("; ")}; or use \`afterSeconds\` fallback.`;
}

function parseReviewAtMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * Translate a simple agent intent (status: done | wait | continue) into the canonical
 * Task reconciliation payload so the agent does not need to understand or maintain
 * the full 16 KB taskReconcileResultSchema. Existing canonical `{ status: "done", output }`
 * and flat `{ state: "converged" | "waiting" | "incomplete" }` calls pass through unchanged.
 */
function normalizeManagedFinishPayload(
  raw: Record<string, unknown>,
): { status?: unknown; summary?: unknown; output?: unknown; facts?: unknown } {
  const isFlatCanonical =
    raw.status === undefined &&
    typeof raw.state === "string" &&
    ["waiting", "converged", "incomplete"].includes(raw.state);
  if (isFlatCanonical) {
    return {
      status: "done",
      summary: typeof raw.summary === "string" ? raw.summary : "",
      output: raw,
    };
  }
  if (raw.status === "blocked") {
    return raw as { status?: unknown; summary?: unknown; output?: unknown; facts?: unknown };
  }
  // When an explicit `output` is provided on `status: "done"` (even if malformed), validate it directly
  // rather than silently replacing it with a translated default.
  if (raw.status === "done" && raw.output !== undefined) {
    return raw as { status?: unknown; summary?: unknown; output?: unknown; facts?: unknown };
  }
  // Host-managed intent translation: done | wait | continue -> canonical Task result.
  if (raw.status === "done" || raw.status === "wait" || raw.status === "continue") {
    const summary = typeof raw.summary === "string" ? raw.summary : "";
    const state = raw.status === "done" ? "converged" : "waiting";
    const reviewAtMs = parseReviewAtMs(raw.reviewAt ?? raw.waitUntil);
    const canonical: Record<string, unknown> = {
      state,
      summary,
      ...(raw.status === "continue" ? { continue: true } : {}),
      ...(reviewAtMs !== undefined ? { reviewAt: reviewAtMs } : {}),
      ...(raw.afterSeconds !== undefined ? { afterSeconds: raw.afterSeconds } : {}),
      ...(raw.response !== undefined ? { response: raw.response } : {}),
      ...(raw.result !== undefined ? { result: raw.result } : {}),
      facts:
        Array.isArray(raw.facts) && raw.facts.length > 0
          ? raw.facts
          : raw.status === "continue" && summary
            ? [summary]
            : raw.facts ?? [],
      ...(raw.requests !== undefined ? { requests: raw.requests } : {}),
      ...(raw.actions !== undefined ? { actions: raw.actions } : {}),
      ...(raw.report !== undefined ? { report: raw.report } : {}),
      ...(state === "waiting"
        ? { conditions: raw.conditions ?? [] }
        : raw.conditions !== undefined
          ? { conditions: raw.conditions }
          : {}),
      ...(raw.communication !== undefined ? { communication: raw.communication } : {}),
      ...(raw.continue !== undefined ? { continue: raw.continue } : {}),
      // Preserve omission when inputKeys is unspecified so Host resultInputKeys()
      // includes both attempt-start and live-acknowledged inputs.
      ...(raw.inputKeys !== undefined ? { inputKeys: raw.inputKeys } : {}),
    };
    return { status: "done", summary, output: canonical, ...(raw.facts !== undefined ? { facts: raw.facts } : {}) };
  }
  return raw as { status?: unknown; summary?: unknown; output?: unknown; facts?: unknown };
}

function formatFinishErrorHint(error: string): string {
  if (error === "Conditions are valid only for waiting") {
    return ' Hint: Need conditions? Use finish status:"wait" or reconcile state:"waiting", no response. Set inputKeys to only the outstanding inputs to resume. If done, omit conditions and select only fulfilled inputs.';
  }
  const hints: string[] = [];
  if (/condition/i.test(error)) {
    hints.push('conditions item: { id, type, subject, owner, expected } or watcher { watch, resource }');
  }
  if (/request/i.test(error)) {
    hints.push('requests item: { id, appId, taskId?, input: { kind, data } }');
  }
  if (/communication/i.test(error)) {
    hints.push('communication item: { id, inputId, message?, replyId?, requestUpdates?, topic? }');
  }
  if (/continue|reviewAt|afterSeconds|waiting/i.test(error)) {
    hints.push('wait/continue: finish({ status: "wait", summary, afterSeconds: 300 }) or finish({ status: "continue", summary, facts: ["..."] })');
  }
  return hints.length > 0 ? ` Hint: ${hints.join(" | ")}` : "";
}

function createManagedTaskFinish(
  input: TaskAgentInput,
  onAcceptedOutput?: (output: unknown) => void,
): AgentTool {
  const base = createFinishTool({ projectRoot: input.executionPaths.workspaceDir });
  // Compact intent-first schema (~900 chars vs 16.7 KB raw taskReconcileResultSchema).
  // Host translates simple intents (done/wait/continue) and validates strictly at runtime.
  const parameters = Type.Object(
    {
      status: Type.Union(
        [Type.Literal("done"), Type.Literal("wait"), Type.Literal("continue"), Type.Literal("blocked")],
        { description: "done=converged, wait=park until condition/waitUntil, continue=next attempt, blocked=checkpoint" },
      ),
      summary: Type.String({ pattern: "\\S", description: "Concise verified summary of this turn." }),
      response: Type.Optional(Type.String({ description: "User-facing reply if owed." })),
      result: Type.Optional(Type.Unknown({ description: "Verified structured result payload." })),
      waitUntil: Type.Optional(Type.Union([Type.String(), Type.Number()], { description: "ISO-8601 or epoch-ms wake time (when status=wait)." })),
      afterSeconds: Type.Optional(Type.Number({ description: "Relative wake delay in seconds (when status=wait)." })),
      facts: Type.Optional(
        Type.Union(
          [Type.Array(Type.String()), Type.Record(Type.String(), Type.Unknown())],
          { description: "Short verified fact strings (or structured evidence on status='blocked')." },
        ),
      ),
      requests: Type.Optional(Type.Array(Type.Unknown())),
      conditions: Type.Optional(Type.Array(Type.Unknown())),
      communication: Type.Optional(Type.Unknown()),
      output: Type.Optional(Type.Unknown()),
    },
    { additionalProperties: true },
  );
  return {
    ...base,
    description:
      "End this Task turn. Use status='done' when fulfilled, 'wait' when waiting on time/conditions/human, 'continue' to resume next attempt, or 'blocked' for a domain checkpoint. The Host manages Task protocol fields.",
    parameters,
    execute: async (toolCallId, params, signal, onUpdate) => {
      const raw = (params && typeof params === "object" && !Array.isArray(params) ? params : {}) as Record<
        string,
        unknown
      >;
      const report = normalizeManagedFinishPayload(raw);
      if (report.status === "done") {
        const schemaAdmission = admitTaskResultForSchema(appTaskAgentResultSchema, report.output);
        if (!schemaAdmission?.ok) {
          const err = schemaAdmission?.error ?? "Done output must satisfy the Task result contract";
          return {
            content: [{
              type: "text" as const,
              text: `finish() error: ${err}${formatFinishErrorHint(err)}`,
            }],
            details: undefined,
          };
        }
        const admitted = normalizeTaskHandlerResult(
          schemaAdmission.result,
          { type: "done", summary: "", runId: null },
          {
            validateAction: input.descriptor.app.tasks?.validateAction,
            validateCondition: input.descriptor.app.tasks?.validateCondition,
          },
        );
        const problem = admitted.resultRejected
          ? admitted.summary
          : (input.validateResult?.(admitted as import("@may-agent/sdk/app").TaskReconcileResult) ?? null);
        if (problem) {
          return {
            content: [{ type: "text" as const, text: `finish() error: ${problem}${formatFinishErrorHint(problem)}` }],
            details: undefined,
          };
        }
        onAcceptedOutput?.(schemaAdmission.result);
        const finished = await base.execute(toolCallId, report, signal, onUpdate);
        return { ...finished, details: { canonicalOutput: schemaAdmission.result } };
      }
      return base.execute(toolCallId, report, signal, onUpdate);
    },
  };
}

function modelCallApprovalTool(approve: NonNullable<TaskAgentInput["approveModelCalls"]>): AgentTool {
  const parameters = Type.Object({
    appId: Type.String({ pattern: "\\S" }),
    taskId: Type.String({ pattern: "\\S" }),
    expectedGeneration: Type.Integer({ minimum: 1 }),
    expectedResourceVersion: Type.Integer({ minimum: 1 }),
    stoppedAttemptId: Type.String({ pattern: "\\S" }),
    reason: Type.String({ pattern: "\\S", maxLength: 500 }),
  }, { additionalProperties: false });
  const tool: AgentTool<typeof parameters> = {
    name: "approve_model_calls",
    label: "Approve one more model-call block",
    executionMode: "sequential",
    description: "Inspect another App's model-limit stop via task_inspect first. Use retryExhausted.attemptId as stoppedAttemptId. Approve one fresh block only if further work is justified and safe. Requeue is not completion.",
    parameters,
    async execute(_id, params, signal) {
      signal?.throwIfAborted();
      const receipt = approve(params);
      return { content: [{ type: "text", text: JSON.stringify(receipt) }], details: receipt };
    },
  };
  return tool;
}

function ownerRetryTool(appId: string, retry: NonNullable<TaskAgentInput["retryTask"]>): AgentTool {
  const parameters = Type.Object({
    appId: Type.Literal(appId),
    taskId: Type.String({ pattern: "\\S" }),
    expectedGeneration: Type.Integer({ minimum: 1 }),
    expectedResourceVersion: Type.Integer({ minimum: 1 }),
  }, { additionalProperties: false });
  const tool: AgentTool<typeof parameters> = {
    name: "task_retry",
    label: "Retry exhausted Task",
    executionMode: "sequential",
    description: `Requeue one exhausted ${appId} Task after checking current evidence and prior effects. Read task_inspect first. Once per generation. Requeued does not mean completed.`,
    parameters,
    async execute(_id, params, signal) {
      signal?.throwIfAborted();
      if (params.appId !== appId) throw new Error("Cannot retry another App's Task");
      const receipt = retry(params);
      return { content: [{ type: "text", text: JSON.stringify(receipt) }], details: receipt };
    },
  };
  return tool;
}

/** Only the owning invocation can read this fixed claim, never pending or other Task input. */
function assignedInputReader(attempt: TaskAttempt): AgentTool | undefined {
  const json = JSON.stringify(attempt.events);
  if (Buffer.byteLength(json) <= 8_192) return;
  const pages = json.match(/.{1,2048}/gsu)!;
  const parameters = Type.Object({
    page: Type.Integer({ minimum: 1, maximum: pages.length }),
  }, { additionalProperties: false });
  const tool: AgentTool<typeof parameters> = {
    name: "read_assigned_input",
    label: "Read assigned input",
    description: `Read this attempt's assigned event JSON in order (pages 1 to ${pages.length}). Concatenate page text without separators.`,
    parameters,
    async execute(_id, { page }, signal) {
      attempt.signal.throwIfAborted();
      signal?.throwIfAborted();
      if (!Number.isInteger(page) || page < 1 || page > pages.length) throw Error("Invalid assigned input page");
      return { content: [{ type: "text", text: pages[page - 1]! }], details: { page, pages: pages.length } };
    },
  };
  return tool;
}

export function selectPiSession(
  input: TaskAgentInput,
  manager: SubagentManager,
  definition: SubagentDefinition | undefined,
  request: NonNullable<AppTaskPolicy["piSession"]>,
): PiSessionStart | undefined {
  const { persistDir } = manager.registryStore;
  const { task, role, events, previousAttempt: prior } = input.attempt;
  const mode = request.choose === undefined
    ? "resume"
    : request.choose(structuredClone({ task, role, events, previousAttempt: prior }));
  if (mode !== undefined && mode !== "reset" && mode !== "resume")
    throw new Error("App piSession.choose must return resume, reset or undefined");
  // Cleanup is independent of history reuse. Fresh B1 must never bypass
  // a live predecessor or an undrained process group.
  const previous = input.priorExecution?.();
  if (previous?.running) throw new Error("Previous Task execution is still running");
  for (const id of previous?.sessions ?? []) {
    if (hasLiveSessionExecution({ persistDir, manager }, id) || readSessionBashProcessGroups(persistDir, id).length) {
      throw new Error("Previous Task execution cleanup is not confirmed");
    }
  }
  // Only history selection is optional; predecessor cleanup is mandatory.
  if (mode === undefined) return;
  const recipient = definition && resolvedExecutionRecipient(definition);
  if (!definition || !recipient || !request.scope.trim() || request.retention !== "session" ||
      definition.contextPreparation || events.communication?.length || events.inputs?.some(i => i.communication) ||
      events.truncated || Buffer.byteLength(JSON.stringify(events)) > 8192) return;
  const scope = createHash("sha256").update(JSON.stringify([
    input.descriptor.id, task.id, task.generation, recipient, definition.name, input.executionPaths,
    definition.model.provider, definition.model.id, definition.tools.map(t => t.name), definition.fileWritePolicy, request.scope,
  ])).digest("hex");
  const accepted = prior?.acceptedResult;
  if (mode !== "resume" || !prior?.sessionId || prior.state !== "completed" || prior.unacceptedResult ||
      prior.generation !== task.generation || !accepted?.inputKeys || accepted.state === "incomplete" ||
      previous?.attemptId !== prior.attemptId || !previous.sessions.includes(prior.sessionId)) return { scope };
  const meta = readSessionMeta(persistDir, prior.sessionId);
  if (meta?.status !== "done" || meta.piRange?.scope !== scope || !meta.piRange.digest ||
      meta.parentSessionId || meta.workflowRunId || meta.agent !== definition.name ||
      meta.taskBinding?.attemptId !== prior.attemptId || meta.taskBinding.appId !== input.descriptor.id ||
      meta.taskBinding.taskId !== task.id || meta.taskBinding.generation !== task.generation) return { scope };
  const range = executionTranscript(persistDir, prior.sessionId);
  if (!range?.sealed || range.end !== range.size) return { scope };
  const proposal = extractFinishParams(range.data.toString("utf8").split("\n").filter(Boolean)
    .flatMap(line => transcriptMessage(JSON.parse(line)) ?? []))?.output;
  if (!proposal || typeof proposal !== "object") return { scope };
  const keys = "inputKeys" in proposal ? proposal.inputKeys : previous.assignedKeys;
  if (!isDeepStrictEqual(keys, accepted.inputKeys) ||
      !["state", "summary", "facts", "response", "result"].every(field =>
        isDeepStrictEqual(Reflect.get(proposal, field), Reflect.get(accepted, field)))) return { scope };
  return { scope, resumeFrom: prior.sessionId };
}

async function executeTaskAgent(
  input: TaskAgentInput,
  manager: SubagentManager,
  definitions: ReadonlyMap<string, SubagentDefinition> | undefined,
): Promise<TaskCapabilityRun> {
  const { descriptor, attempt, event } = input;
  const trace = childEventTrace(event);
  const taskContext = taskExecutionContext(input, definitions);
  const assignment = managedTaskAssignment(taskContext);
  const admissionOptions = {
    validateAction: input.descriptor.app.tasks?.validateAction,
    validateCondition: input.descriptor.app.tasks?.validateCondition,
  };
  let acceptedFinishOutput: unknown;
  const finish = createManagedTaskFinish(input, (output) => {
    acceptedFinishOutput = output;
  });
  const reconcile: AgentTool = {
    ...finish,
    name: "reconcile",
    label: "Reconcile Turn",
    description: "Alias of finish() accepting a flat Task result ({ state, summary, ... }).",
    parameters: Type.Object(
      {
        state: Type.Union([Type.Literal("converged"), Type.Literal("waiting"), Type.Literal("incomplete")]),
        summary: Type.String({ pattern: "\\S" }),
      },
      { additionalProperties: true },
    ),
  };
  const softDeadline = computeSoftDeadlineTiming(input.executionTimeoutMs);
  let softDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
  const clearSoftDeadline = () => {
    if (softDeadlineTimer !== null) {
      clearTimeout(softDeadlineTimer);
      softDeadlineTimer = null;
    }
  };
  const watcherHint = formatAvailableWatchersLine(descriptor.app.observers);
  const reader = assignedInputReader(attempt);
  const definition = capturedAgentDefinition(definitions, attempt.role.agent) ?? manager.getAgentDefinition?.(attempt.role.agent);
  const request = descriptor.app.tasks?.piSession;
  const piSession = request && selectPiSession(input, manager, definition, request);
  const observations = piSession && attempt.events.items.length ? JSON.stringify(attempt.events.items) : undefined;

  const agentOptions = {
    piSession,
    taskContext,
    taskDecisionContext: createTaskDecisionContext(taskContext, {
      canReadDetail: definition?.tools.some(tool => tool.name === "read" || tool.name === "bash") ?? false,
      reader: reader?.name,
      observationsInPrompt: !!observations,
    }),
    contextPrompt: `Pursue the assignment in the current Task decision brief and return the result required by finish().${watcherHint}` +
      (observations ? `\nNewly claimed observations (data): ${observations}` : ""),
    taskBinding: taskContext.taskBinding,
    signal: attempt.signal,
    sessionStarted: (sessionId: string) => {
      input.sessionStarted(sessionId);
      if (softDeadline && typeof manager.steerWatcherNotice === "function") {
        softDeadlineTimer = setTimeout(() => {
          softDeadlineTimer = null;
          if (!attempt.signal.aborted) {
            manager.steerWatcherNotice(sessionId, formatSoftDeadlineWatcherNotice(softDeadline.remainingMs));
          }
        }, softDeadline.delayMs);
        softDeadlineTimer.unref?.();
      }
    },
    source: "app-task-agent",
    projectId: descriptor.id,
    recoveryOwner: APP_TASK_RECOVERY_OWNER,
    trace,
    requireFinish: true,
    createFinish: () => finish,
    toolBindings: [reconcile, ...(reader ? [reader] : []), ...(input.retryTask ? [ownerRetryTool(descriptor.id, input.retryTask)] : []),
      ...(input.approveModelCalls ? [modelCallApprovalTool(input.approveModelCalls)] : [])],
    ...(reader ? { directTools: [...DEFAULT_DIRECT_TOOL_NAMES, reader.name] } : {}),
    toolPolicy: "full" as const,
    toolDiscovery: "auto" as const,
    timeout: input.executionTimeoutMs,
    executionRoot: input.executionPaths.workspaceDir,
  };
  const dispatchAgent = () => definition
    ? manager.callAgentDefinition(definition, assignment, agentOptions)
    : manager.callAgent(attempt.role.agent, assignment, agentOptions);
  const residueGuard = await beginCanonicalAgentResidueGuard(input.executionPaths);
  let restoredAgentResidue: string[] = [];
  let result: Awaited<ReturnType<typeof dispatchAgent>>;
  try {
    result = await dispatchAgent();
  } finally {
    clearSoftDeadline();
    const cleanupPlan = await planCanonicalAgentResidueCleanup(residueGuard);
    restoredAgentResidue = await applyCanonicalAgentResidueCleanup(cleanupPlan);
  }
  const done = result.status === "done";
  if (done && result.finishResult?.status === "blocked") {
    return translateHostedBlockedContribution(input, {
      summary:
        firstNonEmptyString(result.finishResult.summary, result.lastAssistantText, result.error) ??
        `Agent session ${result.sessionId || "unknown"} returned no blocker summary`,
      output: result.finishResult.output,
      facts: result.finishResult.facts,
      runId: result.sessionId || null,
    });
  }
  const resolvedStructuredResult = done
    ? result.structuredResult !== undefined &&
      admitTaskResultForSchema(appTaskAgentResultSchema, result.structuredResult)?.ok
      ? result.structuredResult
      : (acceptedFinishOutput ?? result.structuredResult)
    : undefined;
  const handlerResult = rejectConvergedDirectAgentResidue(
    normalizeTaskHandlerResult(
      resolvedStructuredResult,
      {
        type: done ? "done" : "blocked",
        summary:
          firstNonEmptyString(result.finishResult?.summary, result.lastAssistantText, result.error) ??
          `Agent session ${result.sessionId || "unknown"} returned no result`,
        runId: result.sessionId || null,
      },
      admissionOptions,
    ),
    restoredAgentResidue,
  );
  return {
    handlerResult,
    runId: result.sessionId || null,
    ...(!done ? { executionFailed: true } : {}),
    ...(result.status === "error" && isModelRateLimitError(result.errorMessage) ? { modelRateLimited: true as const } : {}),
  };
}
