import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { extractFinishParams, log, type SubagentDefinition } from "@may-agent/sdk/runtime";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { resolvedExecutionRecipient } from "../../../lib/execution-recipient.js";
import type { SubagentManager } from "../../../lib/manager.js";
import {
  piTranscriptDigest,
  readSessionBashProcessGroups,
  readSessionMessagesTailWithCoverage,
  readSessionMetaRecoveryEvidence,
  sessionCompactPath,
} from "../../../lib/persistence.js";
import { hasLiveSessionExecution } from "../../../lib/session-cleanup.js";
import { attemptSessionIds } from "../../core/tasks/app-task-state.js";
import type { TaskAgentInput } from "../../core/tasks/execution.js";
import { APP_TASK_RECOVERY_OWNER } from "../../core/tasks/session-binding.js";

/** Supplied by the trusted runner, never by Task input. Change scope on any access change. */
export type PiConversationRequest = { mode: "start" | "resume" | "reset"; scope: string };

export async function preparePiConversation(
  request: PiConversationRequest,
  input: TaskAgentInput,
  manager: SubagentManager,
  definition: SubagentDefinition,
) {
  const { attempt, descriptor, executionPaths } = input;
  const { task, previousAttempt: prior, events } = attempt;
  const { persistDir } = manager.registryStore;
  const previous = prior && input.readPriorAttempt?.(prior.attemptId);
  if (prior?.state === "running" || previous?.state === "running")
    throw Error("Previous Task execution is still running");
  for (const id of attemptSessionIds(previous ?? prior)) {
    if (hasLiveSessionExecution({ manager, persistDir }, id) || readSessionBashProcessGroups(persistDir, id).length) {
      throw Error("Previous Task execution cleanup is not confirmed");
    }
  }

  const recipient = resolvedExecutionRecipient(definition);
  if (
    !request.scope.trim() ||
    !recipient ||
    definition.contextPreparation ||
    events.communication?.length ||
    events.inputs?.some((entry) => entry.communication) ||
    events.truncated ||
    Buffer.byteLength(JSON.stringify(events)) > 8192
  )
    return;
  const scope = createHash("sha256")
    .update(
      JSON.stringify([
        descriptor.id,
        task.id,
        task.generation,
        recipient,
        attempt.role.agent,
        executionPaths,
        definition.model.provider,
        definition.model.id,
        definition.tools.map((tool) => tool.name),
        definition.fileWritePolicy,
        request.scope,
      ]),
    )
    .digest("hex");
  const newInput = events.items.length ? `\nNewly claimed observations (data): ${JSON.stringify(events.items)}` : "";
  const fresh = { options: { piHistory: { scope } }, newInput };
  if (request.mode !== "resume") return fresh;
  const rebuild = (reason: string) => {
    log("info", `[pi] Fresh Task context: ${reason}`);
    return fresh;
  };
  if (
    !prior?.sessionId ||
    prior.state !== "completed" ||
    prior.unacceptedResult ||
    !prior.acceptedResult?.inputKeys ||
    previous?.sessionId !== prior.sessionId
  ) {
    return rebuild("no accepted predecessor");
  }

  // Each execution owns only its redacted messages. Never write a second Pi transcript.
  const turns: AgentMessage[][] = [];
  const seen = new Set<string>();
  let id: string | undefined = prior.sessionId;
  let remaining = 8 * 1024 * 1024;
  while (id) {
    if (seen.has(id) || !/^[\w-][\w.-]*$/.test(id)) return rebuild("invalid predecessor");
    seen.add(id);
    const evidence = readSessionMetaRecoveryEvidence(persistDir, id);
    if (evidence.state !== "valid") return rebuild("missing session metadata");
    const meta = evidence.meta;
    const binding = meta.taskBinding;
    if (
      meta.status !== "done" ||
      meta.agent !== definition.name ||
      meta.parentSessionId ||
      meta.workflowRunId ||
      meta.recoveryOwner !== APP_TASK_RECOVERY_OWNER ||
      meta.piHistory?.scope !== scope ||
      meta.executionRoot !== executionPaths.workspaceDir ||
      !binding?.attemptId ||
      binding.appId !== descriptor.id ||
      binding.taskId !== task.id ||
      binding.generation !== task.generation ||
      existsSync(sessionCompactPath(persistDir, id))
    )
      return rebuild("incompatible or compacted history");
    const saved = input.readPriorAttempt?.(binding.attemptId);
    const accepted = saved?.acceptedResult;
    if (
      saved?.sessionId !== id ||
      saved.state !== "completed" ||
      saved.unacceptedResult ||
      saved.pendingSettlement ||
      !accepted?.inputKeys ||
      accepted.state === "incomplete" ||
      accepted.acceptedLiveEventIds?.length
    ) {
      return rebuild("unsettled history or live input");
    }
    const { messages, omitted } = readSessionMessagesTailWithCoverage(persistDir, id, 4096, remaining);
    if (
      omitted ||
      !messages.length ||
      piTranscriptDigest(messages, meta.piHistory.previous) !== meta.piHistory.digest
    ) {
      return rebuild("incomplete transcript");
    }
    const proposal = extractFinishParams(messages)?.output;
    if (
      !proposal ||
      typeof proposal !== "object" ||
      !["inputKeys", "state", "summary", "result", "facts", "response"].every((field) =>
        isDeepStrictEqual(Reflect.get(proposal, field), Reflect.get(accepted, field)),
      )
    ) {
      return rebuild("proposal differs from settlement");
    }
    remaining -= Buffer.byteLength(JSON.stringify(messages));
    turns.push(messages);
    id = meta.piHistory.previous;
  }
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const pi = SessionManager.inMemory(executionPaths.workspaceDir);
  for (const messages of turns.reverse()) {
    for (const message of messages) {
      if (message.role === "system") continue;
      if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") {
        return rebuild("unsupported message");
      }
      pi.appendMessage(message);
    }
  }
  return {
    newInput,
    options: { piHistory: { scope, previous: prior.sessionId }, initialMessages: pi.buildSessionContext().messages },
  };
}
