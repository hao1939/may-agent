import type { AppObserver, ResourceObserver, TaskAttempt } from "@may-agent/sdk/app";
import {
  admitTaskResultForSchema,
  taskAgentResultSchema as appTaskAgentResultSchema,
} from "@may-agent/sdk/app";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { createFinishTool } from "@may-agent/sdk/runtime";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { resolvedExecutionRecipient } from "../../../lib/execution-recipient.js";
import type { SubagentManager } from "../../../lib/manager.js";
import type { SubagentDefinition } from "@may-agent/sdk/runtime";
import { childEventTrace } from "../../core/events/bus.js";
import { projectAppTaskChildPromptContext } from "../../core/tasks/app-task-context.js";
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
import { routeTaskWithDecisionModel } from "./decision-router.js";
import { createLoadContextTool, renderContextManifest, type ContextSlice } from "./context-manifest.js";

function firstNonEmptyString(...values: unknown[]): string | null {
  for (const v of values) if (typeof v === "string" && v.trim()) return v.trim();
  return null;
}

function extractInputKeys(events: TaskAttempt["events"]): string[] {
  const keys = new Set<string>();
  const scan = (node: unknown, depth = 0): void => {
    if (depth > 5 || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node.slice(-10)) scan(item, depth + 1);
      return;
    }
    const rec = node as Record<string, unknown>;
    for (const k of ["inputKey", "idempotencyKey", "inputId"]) {
      if (typeof rec[k] === "string" && rec[k].trim()) keys.add(rec[k].trim());
    }
    for (const k of ["event", "data", "request", "input"]) {
      if (rec[k]) scan(rec[k], depth + 1);
    }
  };
  scan(events.items);
  scan(events.communication);
  return [...keys].slice(-8);
}

function summarizeAttemptInput(events: TaskAttempt["events"]): string {
  const summary = {
    itemCount: events.items?.length ?? 0,
    communicationCount: events.communication?.length ?? 0,
    continuedInputCount: events.continuedInputs?.length ?? 0,
    inputKeys: extractInputKeys(events),
    recentItems: (events.items ?? []).slice(-3).map((item) => {
      const rec = item as Record<string, unknown>;
      const ev = (rec.event as Record<string, unknown> | undefined) ?? {};
      return {
        observedAt: rec.observedAt,
        type: ev.type,
        message: extractLatestUserInput({ items: [item] } as TaskAttempt["events"]),
      };
    }),
  };
  return JSON.stringify(summary, null, 2);
}

function extractLatestUserInput(events: TaskAttempt["events"]): string | null {
  const candidates: unknown[] = [
    ...(events.items ?? []).slice(-3).reverse(),
    ...(events.communication ?? []).slice(-2).reverse(),
  ];
  const findText = (node: unknown, depth = 0): string | null => {
    if (depth > 8 || !node) return null;
    if (typeof node === "string") return node.trim() || null;
    if (typeof node !== "object") return null;
    const rec = node as Record<string, unknown>;
    for (const key of ["message", "text", "body", "prompt", "content"]) {
      if (typeof rec[key] === "string" && rec[key].trim()) return rec[key].trim();
    }
    for (const key of ["request", "data", "input", "payload", "event", "context"]) {
      const nested = findText(rec[key], depth + 1);
      if (nested) return nested;
    }
    return null;
  };
  for (const item of candidates) {
    const found = findText(item);
    if (found) return found.slice(0, 600);
  }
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

function createThinFinishParameters() {
  return Type.Object(
    {
      state: Type.Union([Type.Literal("converged"), Type.Literal("waiting"), Type.Literal("incomplete")], {
        description: "converged=done/answered, waiting=awaiting requests/conditions, incomplete=partial/blocked",
      }),
      summary: Type.String({ minLength: 1, description: "Short factual summary of what was done or decided." }),
      response: Type.Optional(Type.String({ description: "Plain-language reply to the human (only when replying to human)." })),
      facts: Type.Optional(Type.Array(Type.String())),
      result: Type.Optional(
        Type.Record(Type.String(), Type.Unknown(), {
          description: "Optional structured JSON object (must be an object like { ... }, never a string; omit if unused).",
        }),
      ),
      requests: Type.Optional(Type.Array(Type.Unknown())),
      conditions: Type.Optional(Type.Array(Type.Unknown())),
    },
    { additionalProperties: true },
  );
}

function createManagedTaskFinish(input: TaskAgentInput): AgentTool {
  const base = createFinishTool({ projectRoot: input.executionPaths.workspaceDir });
  const compactMode = process.env.MAY_COMPACT_TOOL_SCHEMAS === "1";
  const managedOutputSchema = Type.Union([
    Type.Unsafe({
      ...structuredClone(appTaskAgentResultSchema),
      description: "Required when status is done: the canonical Task attempt result.",
    }),
    Type.Unknown({
      description: "When status is blocked, unrestricted domain checkpoint output; it is not a Task decision.",
    }),
  ], {
    description:
      "For status=done, return the canonical Task attempt result. For status=blocked, any domain checkpoint output is allowed.",
  });
  const parameters = compactMode
    ? createThinFinishParameters()
    : Type.Object(
        {
          status: Type.Union([Type.Literal("done"), Type.Literal("blocked")], {
            description: "done requires canonical Task output; blocked retains unrestricted checkpoint output.",
          }),
          summary: Type.String({ pattern: "\\S" }),
          output: Type.Optional(managedOutputSchema),
          facts: Type.Optional(Type.Unknown()),
        },
        { additionalProperties: false },
      );
  return {
    ...base,
    description: compactMode
      ? "End this turn and submit your Task result. Pass { state, summary, response? } (extra contract fields allowed; validation feedback will guide fixes if needed)."
      : `${base.description} Done output must satisfy the Task result contract; blocked output remains domain checkpoint data.`,
    parameters,
    execute: async (toolCallId, params, signal, onUpdate) => {
      const raw = (params && typeof params === "object" && !Array.isArray(params) ? { ...params } : {}) as Record<
        string,
        unknown
      >;
      // Tolerate minor scalar coercion from smaller/local models so finish() never loops on trivial type nits
      if (compactMode) {
        if (typeof raw.result === "string") {
          raw.result = raw.result.trim() ? { text: raw.result.trim() } : undefined;
        }
        if (typeof raw.facts === "string") {
          raw.facts = raw.facts.trim() ? [raw.facts.trim()] : undefined;
        }
      }
      const isFlatTaskResult =
        raw.status === undefined &&
        typeof raw.state === "string" &&
        ["waiting", "converged", "incomplete"].includes(raw.state);
      const report = isFlatTaskResult
        ? {
            status: "done" as const,
            summary: typeof raw.summary === "string" ? raw.summary : "",
            output: raw,
          }
        : (raw as { status?: unknown; output?: unknown });
      const hintSuffix = compactMode
        ? '\nHint: Use { "state": "converged", "summary": "...", "response": "..." } to reply/complete, or { "state": "waiting", "summary": "...", "requests": [...], "conditions": [...] } to wait. Call load_context({ ids: ["schema:finish"] }) for the full schema.'
        : "";
      if (report.status === "done") {
        const schemaAdmission = admitTaskResultForSchema(appTaskAgentResultSchema, report.output);
        if (!schemaAdmission?.ok) {
          return {
            content: [{
              type: "text" as const,
              text: `finish() error: ${schemaAdmission?.error ?? "Done output must satisfy the Task result contract"}${hintSuffix}`,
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
          return { content: [{ type: "text" as const, text: `finish() error: ${problem}${hintSuffix}` }], details: undefined };
        }
      }
      return base.execute(toolCallId, report, signal, onUpdate);
    },
  };
}

const INLINE_ATTEMPT_INPUT_LIMIT_BYTES = 3_000;
const MAX_TASK_PI_SESSION_BYTES = 60_000;

function taskSessionDir(appId: string, taskId: string): string {
  const stateRoot = process.env.STATE_DIR?.trim() || "/tmp/may-agent-state";
  const safeKey = `${appId}__${taskId}`.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120);
  return join(stateRoot, "task-sessions", safeKey);
}

function formatCompactDependencyCatalog(catalog: ReturnType<TaskAgentInput["dependencies"]["slice"]>): string[] {
  if (!catalog.length) return [];
  const lines = [
    "",
    "## Installed Apps (read project.json for full details)",
    ...catalog.map((dep) => {
      const rec = dep as Record<string, unknown>;
      const id = String(rec.appId ?? rec.id ?? "unknown");
      const owner = rec.owner ? ` (owner: ${String(rec.owner)})` : "";
      const summary = String(rec.description ?? rec.goal ?? "").replace(/\s+/g, " ").slice(0, 140);
      return `- \`${id}\`${owner}${summary ? `: ${summary}` : ""}`;
    }),
  ];
  return lines;
}

function formatAttemptInputSection(
  reconciliationEvents: TaskAttempt["events"],
  appId: string,
  taskId: string,
): string[] {
  if (!reconciliationEvents.items.length && !reconciliationEvents.continuedInputs?.length) return [];
  const compactJson = JSON.stringify(reconciliationEvents);
  if (Buffer.byteLength(compactJson) <= INLINE_ATTEMPT_INPUT_LIMIT_BYTES) {
    return ["", "## Assigned Attempt Input", "```json", compactJson, "```"];
  }
  const dir = taskSessionDir(appId, taskId);
  mkdirSync(dir, { recursive: true });
  const spillPath = join(dir, "attempt-input.json");
  writeFileSync(spillPath, JSON.stringify(reconciliationEvents, null, 2), "utf8");
  const latestItem = reconciliationEvents.items[reconciliationEvents.items.length - 1];
  const latestComm = reconciliationEvents.communication?.[reconciliationEvents.communication.length - 1];
  const summary = {
    spilledTo: spillPath,
    totalBytes: Buffer.byteLength(compactJson),
    itemCount: reconciliationEvents.items.length,
    communicationCount: reconciliationEvents.communication?.length ?? 0,
    continuedInputCount: reconciliationEvents.continuedInputs?.length ?? 0,
    ...(latestComm ? { latestCommunication: latestComm } : {}),
    ...(latestItem ? { latestItem } : {}),
  };
  const summaryJson = JSON.stringify(summary);
  return [
    "",
    "## Assigned Attempt Input (summary — read full JSON from `spilledTo` only if needed)",
    "```json",
    summaryJson.length <= INLINE_ATTEMPT_INPUT_LIMIT_BYTES
      ? summaryJson
      : JSON.stringify({
          spilledTo: spillPath,
          totalBytes: Buffer.byteLength(compactJson),
          itemCount: reconciliationEvents.items.length,
          communicationCount: reconciliationEvents.communication?.length ?? 0,
          continuedInputCount: reconciliationEvents.continuedInputs?.length ?? 0,
        }),
    "```",
  ];
}

function loadTaskPiSession(appId: string, taskId: string, agent: string): AgentMessage[] | undefined {
  if (process.env.MAY_INCREMENTAL_SESSIONS === "0") return undefined;
  try {
    const filePath = join(taskSessionDir(appId, taskId), "pi-session.json");
    if (!existsSync(filePath)) return undefined;
    const raw = readFileSync(filePath, "utf8");
    if (Buffer.byteLength(raw) > MAX_TASK_PI_SESSION_BYTES) return undefined;
    const parsed = JSON.parse(raw) as { taskId?: string; agent?: string; messages?: unknown };
    if (parsed.taskId !== taskId || parsed.agent !== agent || !Array.isArray(parsed.messages) || parsed.messages.length === 0) {
      return undefined;
    }
    return parsed.messages as AgentMessage[];
  } catch {
    return undefined;
  }
}

function saveTaskPiSession(appId: string, taskId: string, agent: string, messages: AgentMessage[] | undefined): void {
  if (process.env.MAY_INCREMENTAL_SESSIONS === "0" || !messages || messages.length === 0) return;
  try {
    const payload = JSON.stringify({ taskId, agent, messages });
    if (Buffer.byteLength(payload) > MAX_TASK_PI_SESSION_BYTES) return;
    const dir = taskSessionDir(appId, taskId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "pi-session.json"), payload, "utf8");
  } catch {
    // Best-effort cache; may.db remains durable source of truth.
  }
}

async function executeTaskAgent(
  input: TaskAgentInput,
  manager: SubagentManager,
  definitions: ReadonlyMap<string, SubagentDefinition> | undefined,
): Promise<TaskCapabilityRun> {
  const { descriptor, attempt, event } = input;
  const task = attempt.task;
  const reconciliationEvents = attempt.events;
  const trace = childEventTrace(event);
  const dependencyCatalog = input.dependencies;
  const restoredSessionMessages = loadTaskPiSession(descriptor.id, task.id, attempt.role.agent);
  const useManifestMode = process.env.MAY_CONTEXT_MANIFEST === "1";
  const attemptInputSection = formatAttemptInputSection(reconciliationEvents, descriptor.id, task.id);

  // Step 0 ($0 deterministic Host pre-collection): build named slices for pull-on-demand loading
  const manifestSlices: ContextSlice[] = [];
  if (useManifestMode) {
    const fullTaskDetails = JSON.stringify({
      appId: descriptor.id,
      taskId: task.id,
      generation: task.generation,
      resourceVersion: attempt.resourceVersion,
      agent: attempt.role.agent,
      outcome: task.outcome,
      acceptance: task.acceptance,
      input: task.input ?? {},
      children: projectAppTaskChildPromptContext(input.childContext),
      waits: attempt.waits,
      paths: input.executionPaths,
      declaredOutputs: attempt.declaredOutputPaths,
      ...(attempt.previousAttempt ? { previousAttempt: attempt.previousAttempt } : {}),
    });
    manifestSlices.push({
      id: "task_details",
      summary: `Full task spec, acceptance, paths, waits (gen=${task.generation}, rv=${attempt.resourceVersion})`,
      content: fullTaskDetails,
    });
    if (reconciliationEvents.items.length || reconciliationEvents.continuedInputs?.length || reconciliationEvents.communication?.length) {
      manifestSlices.push({
        id: "attempt_input_summary",
        summary: `Compact summary of ${reconciliationEvents.items.length} event(s) & inputKeys`,
        content: summarizeAttemptInput(reconciliationEvents),
      });
      manifestSlices.push({
        id: "attempt_input",
        summary: `Full raw JSON (${reconciliationEvents.items.length} event(s), ${reconciliationEvents.communication?.length ?? 0} communication(s))`,
        content: JSON.stringify(reconciliationEvents),
      });
    }
    if (dependencyCatalog.length) {
      manifestSlices.push({
        id: "installed_apps",
        summary: `${dependencyCatalog.length} installed App target(s)`,
        content: formatCompactDependencyCatalog(dependencyCatalog).join("\n").trim(),
      });
    }
    manifestSlices.push({
      id: "schema:finish",
      summary: "Full TaskReconcileResult JSON schema (load only if finish() validation needs advanced fields)",
      content: JSON.stringify(appTaskAgentResultSchema, null, 2),
    });
    for (const [id, relPath, summary] of [
      ["playbook:common-sense", "shared/knowledge/common-sense-reference.md", "Full shared rules, Git/PR rules & DB schema footguns"],
      ["playbook:may", "projects/may.app/agents/may/knowledge/operating-playbook.md", "May deputy authority, PR ownership, hygiene & Telegram cards"],
      ["playbook:task-execution", "projects/alex.app/docs/2b-manual/task-execution-guide/SKILL.md", "Task Conditions, escalations, recovery & repair feedback"],
    ] as const) {
      const absPath = join(process.env.PROJECT_ROOT || "/app", relPath);
      if (existsSync(absPath)) {
        try {
          manifestSlices.push({ id, summary, content: readFileSync(absPath, "utf8") });
        } catch {}
      }
    }
  }

  const latestUserInput = extractLatestUserInput(reconciliationEvents);
  const pendingInputKeys = extractInputKeys(reconciliationEvents);

  const basePrompt = restoredSessionMessages
    ? [
        `## Incremental Task Wake (task=${task.id}, gen=${task.generation}, rv=${attempt.resourceVersion})`,
        "Continue this Task from the prior session context. Only new/changed state is shown below.",
        ...(latestUserInput ? ["", `Latest message: ${latestUserInput}`] : []),
        ...(pendingInputKeys.length ? [`Pending inputKeys: ${JSON.stringify(pendingInputKeys)}`] : []),
        ...(attempt.waits?.length ? ["", "### Active Waits", "```json", JSON.stringify(attempt.waits), "```"] : []),
        ...(useManifestMode ? ["", renderContextManifest(manifestSlices)] : attemptInputSection),
      ].join("\n")
    : useManifestMode
      ? [
          `## Focus (app=${descriptor.id}, task=${task.id}, agent=${attempt.role.agent})`,
          ...(task.outcome ? [`Outcome: ${String(task.outcome).slice(0, 300)}`] : []),
          ...(latestUserInput ? [`Latest user input: ${latestUserInput}`] : []),
          ...(pendingInputKeys.length ? [`Pending inputKeys: ${JSON.stringify(pendingInputKeys)}`] : []),
          "",
          "Extract the intention first. If you can answer directly, call `finish()` immediately. Otherwise call `load_context({ ids: [...] })` for context slices and `load_capability({ packs: [...] })` before using extra tools (`coding`, `query_db`, `tasks`, `agents`). Keep working until fulfilled or human input is required.",
          "",
          renderContextManifest(manifestSlices),
        ].join("\n")
      : [
        ...(attempt.events.communication?.length
          ? [
              "This Task handles communication through saved input context. Use communication changes in finish() to publish a message, accept/refine an ask, or record its disposition. Select inputId from events.inputs; infra retains the recipient and delivery route. Keep the original human promise when requesting a contribution from another Task. A message does not imply fulfillment or convergence: use ordinary waiting/continue/requests/Conditions while work remains. Request records alone do not schedule execution. Keep background work quiet unless a useful message is owed. Read every assigned Request in events.communication before working. Close a Request only with its own explanation and evidence. An open Request requires continuing work or a real wait, and prevents convergence. Use requests plus request Conditions to commission independent work and receive its result; the original human promise stays here.",
            ]
          : []),
        "## Reconciliation Task",
        "```json",
        JSON.stringify({
          appId: descriptor.id,
          taskId: task.id,
          generation: task.generation,
          resourceVersion: attempt.resourceVersion,
          agent: attempt.role.agent,
          outcome: task.outcome,
          acceptance: task.acceptance,
          input: task.input ?? {},
          children: projectAppTaskChildPromptContext(input.childContext),
          waits: attempt.waits,
          paths: input.executionPaths,
          declaredOutputs: attempt.declaredOutputPaths,
          ...(attempt.previousAttempt ? { previousAttempt: attempt.previousAttempt } : {}),
        }),
        "```",
        ...formatCompactDependencyCatalog(dependencyCatalog),
        ...attemptInputSection,
      ].join("\n");

  const decisionRoute = await routeTaskWithDecisionModel(basePrompt);
  const prompt = decisionRoute?.playbookHint
    ? `${basePrompt}\n\n> Proactive context hint (read on demand if needed): \`${decisionRoute.playbookHint}\``
    : basePrompt;

  const taskContext = taskExecutionContext(input, definitions);
  const admissionOptions = {
    validateAction: input.descriptor.app.tasks?.validateAction,
    validateCondition: input.descriptor.app.tasks?.validateCondition,
  };
  const finish = createManagedTaskFinish(input);
  const reconcile: AgentTool = {
    ...finish,
    name: "reconcile",
    label: "Reconcile Turn",
    description: "Return this owning Task attempt's reconciliation decision and end the current turn.",
    parameters: Type.Unsafe({
      ...structuredClone(appTaskAgentResultSchema),
      description: "Flat Task attempt reconciliation result, validated by the owning Task adapter.",
    }),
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

  const agentOptions = {
    taskContext,
    ...(useManifestMode
      ? {}
      : {
          contextPrompt: `Pursue the assignment in the current Task decision brief and return the result required by finish().${watcherHint}`,
        }),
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
    toolBindings: [
      ...(process.env.MAY_COMPACT_TOOL_SCHEMAS === "1" ? [] : [reconcile]),
      ...(useManifestMode && manifestSlices.length > 0 ? [createLoadContextTool(manifestSlices)] : []),
    ],
    toolPolicy: "full" as const,
    timeout: input.executionTimeoutMs,
    executionRoot: input.executionPaths.workspaceDir,
    ...(restoredSessionMessages ? { initialMessages: restoredSessionMessages } : {}),
  };
  const definition = capturedAgentDefinition(definitions, attempt.role.agent);
  const dispatchAgent = () => definition
    ? manager.callAgentDefinition(definition, prompt, agentOptions)
    : manager.callAgent(attempt.role.agent, prompt, agentOptions);
  const residueGuard = await beginCanonicalAgentResidueGuard(input.executionPaths);
  let restoredAgentResidue: string[] = [];
  let result: Awaited<ReturnType<typeof dispatchAgent>>;
  try {
    result = await dispatchAgent();
    if (result.status === "done" && Array.isArray(result.messages) && result.messages.length > 0) {
      saveTaskPiSession(descriptor.id, task.id, attempt.role.agent, result.messages);
    }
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
  const handlerResult = rejectConvergedDirectAgentResidue(
    normalizeTaskHandlerResult(
      done ? result.structuredResult : undefined,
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
