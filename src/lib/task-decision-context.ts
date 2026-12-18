import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { TaskAttempt, TaskDetail, TaskReconciliationEvents } from "@may-agent/sdk/app";
import { join } from "node:path";
import { writeContentAddressedJson } from "./artifacts.js";
import type { TaskExecutionContext } from "./task-execution-context.js";
import { taskWorkContext, taskWorkGuidance, taskWorkloadGuidance } from "./task-work-context.js";

const SECTION_BYTES = 1_600;
const INPUT_EVENT_BYTES = 1_100;
const INPUT_CONTENT_BYTES = 700;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
const pointerKey = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** Structural previews only: never infer importance, truth or fulfillment from content. */
function preview(value: unknown, budget: number, pointer: string, depth = 0): unknown {
  if (bytes(value) <= budget) return value;
  const omitted = { omitted: true, pointer };
  if (typeof value === "string") {
    // Code points preserve Unicode; the final byte check also covers JSON escaping.
    const wrapperBytes = bytes({ ...omitted, preview: "" });
    const maxChars = Math.max(0, budget - wrapperBytes);
    const points = [...value].slice(0, maxChars);
    let text = points.join("");
    while (bytes({ ...omitted, preview: text }) > budget && points.length) {
      points.pop();
      text = points.join("");
    }
    return { ...omitted, preview: text };
  }
  if (!value || typeof value !== "object" || depth >= 6) return omitted;
  const entries = Object.entries(value);
  const selected: Array<[string, unknown]> = [];
  for (const [key, item] of entries) {
    const next = preview(item, Math.min(600, Math.floor(budget / 2)), `${pointer}/${pointerKey(key)}`, depth + 1);
    const candidate = [...selected, [key, next] as [string, unknown]];
    if (bytes({ ...omitted, preview: Object.fromEntries(candidate), totalItems: entries.length }) > budget) break;
    selected.push([key, next]);
  }
  return {
    ...omitted,
    preview: Array.isArray(value) ? selected.map(([, item]) => item) : Object.fromEntries(selected),
    totalItems: entries.length,
  };
}

function previewTaskInputEvent(value: unknown, pointer: string): unknown {
  if (bytes(value) <= INPUT_EVENT_BYTES) return value;
  const item = record(value);
  const event = record(item?.event);
  const data = record(event?.data);
  if (!item || !event || !data) return preview(value, INPUT_EVENT_BYTES, pointer);

  const request = record(data?.request);
  const input = record(request?.input ?? data?.input);
  if (!input) {
    // Non-request events (e.g. dependency returns, review reports, observations)
    // still preserve their envelope identity and a dedicated data budget/pointer.
    const candidate = {
      omitted: true,
      pointer,
      preview: {
        ...(item.eventId === undefined ? {} : { eventId: item.eventId }),
        observedAt: item.observedAt,
        event: {
          type: event.type,
          ...(event.target === undefined ? {} : { target: event.target }),
          data: preview(data, INPUT_CONTENT_BYTES, `${pointer}/event/data`),
        },
      },
    };
    return bytes(candidate) <= INPUT_EVENT_BYTES ? candidate : preview(value, INPUT_EVENT_BYTES, pointer);
  }

  const inputPointer = `${pointer}/event/data/${request ? "request/input" : "input"}`;
  const inputPreview = {
    kind: input.kind,
    data: preview(input.data, INPUT_CONTENT_BYTES, `${inputPointer}/data`),
  };
  const candidate = {
    omitted: true,
    pointer,
    preview: {
      ...(item.eventId === undefined ? {} : { eventId: item.eventId }),
      observedAt: item.observedAt,
      event: {
        type: event.type,
        data: {
          ...(data.appId === undefined ? {} : { appId: data.appId }),
          ...(data.taskId === undefined ? {} : { taskId: data.taskId }),
          ...(data.idempotencyKey === undefined ? {} : { idempotencyKey: data.idempotencyKey }),
          ...(request ? { request: { id: request.id, input: inputPreview } } : { input: inputPreview }),
        },
      },
    },
  };
  return bytes(candidate) <= INPUT_EVENT_BYTES ? candidate : preview(value, INPUT_EVENT_BYTES, pointer);
}

function previewTaskInputItems(value: unknown, pointer: string): unknown {
  if (!Array.isArray(value) || bytes(value) <= SECTION_BYTES) return value;
  const selected: unknown[] = [];
  for (let index = 0; index < value.length; index++) {
    const next = previewTaskInputEvent(value[index], `${pointer}/${index}`);
    if (bytes({ omitted: true, pointer, preview: [...selected, next], totalItems: value.length }) > SECTION_BYTES)
      break;
    selected.push(next);
  }
  return { omitted: true, pointer, preview: selected, totalItems: value.length };
}

function previewTaskInputBatch(value: unknown, pointer: string): unknown {
  if (bytes(value) <= SECTION_BYTES) return value;
  const batch = record(value);
  if (!batch) return preview(value, SECTION_BYTES, pointer);
  return {
    omitted: true,
    pointer,
    preview: Object.fromEntries(
      Object.entries(batch).map(([key, item]) => [
        key,
        key === "items" || key === "continuedInputs"
          ? previewTaskInputItems(item, `${pointer}/${pointerKey(key)}`)
          : preview(item, 300, `${pointer}/${pointerKey(key)}`),
      ]),
    ),
    totalItems: Object.keys(batch).length,
  };
}

function previewTaskInputs(value: unknown): unknown {
  const groups = record(value);
  if (!groups) return preview(value, SECTION_BYTES, "/events");
  return Object.fromEntries(
    Object.entries(groups).map(([key, batch]) => [key, previewTaskInputBatch(batch, `/events/${pointerKey(key)}`)]),
  );
}

function isEmptySectionValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value as Record<string, unknown>).length === 0;
  return false;
}

function compactInstalledAppsPreview(dependencies: unknown): unknown {
  if (!Array.isArray(dependencies) || dependencies.length === 0) return undefined;
  let stripped = false;
  const previewItems = dependencies.map((entry) => {
    if (!entry || typeof entry !== "object") return entry;
    const rec = entry as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.some((k) => k !== "id" && k !== "appId" && k !== "name" && k !== "description" && k !== "responsibility" && k !== "summary")) {
      stripped = true;
    }
    const id = String(rec.id ?? rec.appId ?? rec.name ?? "unknown");
    const rawDesc = String(rec.description ?? rec.responsibility ?? rec.summary ?? "").replace(/\s+/g, " ").trim();
    if (rawDesc.length > 120) stripped = true;
    const desc = rawDesc.slice(0, 120);
    return desc ? { id, description: desc } : { id };
  });
  return stripped
    ? {
        omitted: true,
        pointer: "/related/installedAppsAtAttemptStart",
        preview: previewItems,
        totalItems: dependencies.length,
      }
    : previewItems;
}

function assignment(task: TaskDetail, agent = task.agent) {
  return {
    agent,
    creator: task.creator,
    outcome: task.outcome,
    ...(Array.isArray(task.acceptance) && task.acceptance.length > 0 ? { acceptance: task.acceptance } : {}),
  };
}

/** Session receipt and preparer input, not a second rendering of changing work. */
export function managedTaskAssignment(context: TaskExecutionContext): string {
  const { task, agent, resourceVersion, events } = context.reconciliation;
  return JSON.stringify({
    ...context.taskBinding,
    resourceVersion,
    ...assignment(task, agent),
    ...(!isEmptySectionValue(task.input) ? { input: task.input } : {}),
    ...(events.inputs !== undefined ? { inputKeys: events.inputs.map(input => input.key) } : {}),
  });
}

/** Shared facts for model presentation; the Task remains the only state authority. */
export function taskDecisionState(task: TaskDetail, events: TaskReconciliationEvents, workload?: TaskAttempt["workload"]) {
  const current: Record<string, unknown> = {
    ...(task.summary !== undefined && task.summary !== null ? { summary: task.summary } : {}),
    ...(task.result !== undefined && task.result !== null ? { result: task.result } : {}),
    ...(Array.isArray(task.facts) && task.facts.length > 0 ? { facts: task.facts } : {}),
    ...(task.response !== undefined && task.response !== null ? { response: task.response } : {}),
    ...(task.acceptedAttempt !== undefined && task.acceptedAttempt !== null
      ? { acceptedAttempt: task.acceptedAttempt }
      : {}),
  };
  return {
    assignment: assignment(task),
    ...(Object.keys(current).length > 0 ? { current } : {}),
    ...(!isEmptySectionValue(task.conditions) ? { conditions: task.conditions } : {}),
    ...(!isEmptySectionValue(task.currentObligations) ? { obligations: task.currentObligations } : {}),
    ...(!isEmptySectionValue(task.acceptedEvidence) ? { evidence: task.acceptedEvidence } : {}),
    events: { attemptInput: events, pendingInput: task.pendingEvents },
    ...(!isEmptySectionValue(task.input) ? { input: task.input } : {}),
    ...(workload ? { workloadAtAttemptStart: workload } : {}),
  };
}

function previewCurrentTaskState(value: unknown): unknown {
  if (bytes(value) <= SECTION_BYTES) return value;
  const cur = record(value);
  if (!cur) return preview(value, SECTION_BYTES, "/current");
  return {
    omitted: true,
    pointer: "/current",
    preview: {
      ...(cur.summary !== undefined ? { summary: preview(cur.summary, 600, "/current/summary") } : {}),
      ...(cur.facts !== undefined ? { facts: preview(cur.facts, 900, "/current/facts") } : {}),
      ...(cur.result !== undefined ? { result: preview(cur.result, 700, "/current/result") } : {}),
      ...(cur.response !== undefined ? { response: preview(cur.response, 400, "/current/response") } : {}),
      ...(cur.acceptedAttempt !== undefined
        ? { acceptedAttempt: preview(cur.acceptedAttempt, 300, "/current/acceptedAttempt") }
        : {}),
    },
    totalItems: Object.keys(cur).length,
  };
}

/** Keep sections independently visible; omitted material keeps its JSON pointer. */
export function previewTaskDecisionSections(full: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(full).map(([key, value]) => [
      key,
      key === "events"
        ? previewTaskInputs(value)
        : key === "current"
          ? previewCurrentTaskState(value)
          : preview(
              value,
              key === "input" || key === "related" || key === "previousAttempt" || key === "waitsAtAttemptStart"
                ? 800
                : SECTION_BYTES,
              `/${key}`,
            ),
    ]),
  );
}

/** One worker's disposable model view. Task records and result accounting remain authoritative. */
export function createTaskDecisionContext(
  context: TaskExecutionContext,
  owner?: { canReadDetail: boolean; reader?: string; newInputInPrompt?: boolean; resumed?: boolean },
): (afterCompaction?: boolean) => Promise<AgentMessage> {
  let known = context.details?.task ?? context.reconciliation.task;
  let knownAt: string | undefined;
  return async (afterCompaction = false) => {
    let refresh: Record<string, unknown> = { available: true };
    try {
      const current = await context.taskRead.get(context.taskBinding.taskId);
      if (!current) throw new Error("Current Task is unavailable");
      if (current.id !== context.taskBinding.taskId || current.generation !== context.taskBinding.generation) {
        refresh = {
          available: false,
          reason: "Execution binding no longer matches the current Task",
          bindingCurrent: false,
        };
      } else {
        known = current;
        knownAt = new Date().toISOString();
      }
    } catch (error) {
      refresh = { available: false, reason: String(error).slice(0, 300) };
    }
    const rec = context.reconciliation;
    const work = taskWorkContext(known, rec.events, rec.previousAttempt);
    let createdAssignments: Record<string, unknown> = {
      available: false,
      reason: "Creator-scoped Task discovery is not installed; absence is not an empty work list.",
    };
    let createdAssignmentsReadAt: string | undefined;
    if (context.taskRead.created) {
      try {
        const { observedAt, ...page } = await context.taskRead.created({ limit: 5 });
        if (page.creator.appId !== context.taskBinding.appId || page.creator.taskId !== context.taskBinding.taskId)
          throw new Error("Created Task observation does not match this attempt's creator identity");
        createdAssignments = { available: true, ...page };
        // Freshness belongs to this read, not the content-addressed facts below.
        createdAssignmentsReadAt = observedAt;
      } catch (error) {
        createdAssignments = { available: false, reason: String(error).slice(0, 300) };
      }
    }
    const environment = {
      paths: context.executionPaths,
      ...(context.details?.declaredOutputs?.length ? { declaredOutputs: context.details.declaredOutputs } : {}),
    };
    const full = {
      ...taskDecisionState(known, rec.events, rec.workload),
      work,
      environment,
      related: {
        childrenAtAttemptStart: rec.children,
        ...(context.details?.dependencies?.length
          ? { installedAppsAtAttemptStart: context.details.dependencies }
          : {}),
      },
      ...(rec.previousAttempt !== undefined ? { previousAttempt: rec.previousAttempt } : {}),
      ...(!isEmptySectionValue(rec.waits) ? { waitsAtAttemptStart: rec.waits } : {}),
    };
    const observed = {
      refresh,
      snapshot: knownAt ? "last-successful-read" : "attempt-start",
      ...(knownAt ? { readAt: knownAt } : {}),
      ...(createdAssignmentsReadAt ? { createdAssignmentsReadAt } : {}),
      resourceVersion: known?.resourceVersion ?? null,
    };
    // Current evidence stays disposable; only new observations enter Pi history.
    const claim = owner?.newInputInPrompt && !afterCompaction
      ? { ...rec.events, items: undefined, itemsInCurrentUserMessage: rec.events.items.length }
      : rec.events;
    if (owner?.resumed && !afterCompaction && refresh.available === true && !rec.workload) {
      const update = JSON.stringify({
        binding: context.taskBinding, observed, ...full, createdAssignments,
        events: { ...full.events, attemptInput: claim },
      });
      if (Buffer.byteLength(update) <= 8192) {
        return {
          role: "user", timestamp: Date.now(),
          content: [{ type: "text", text:
            "Task wake update. Prior messages are history only. Follow the current assignment and accepted settlement. " +
            "Continuing inputs remain owed; pending inputs are not claimed.\n" + update }],
        };
      }
    }
    const compactRelated = {
      childrenAtAttemptStart: rec.children,
      ...(context.details?.dependencies?.length
        ? { installedAppsAtAttemptStart: compactInstalledAppsPreview(context.details.dependencies) }
        : {}),
    };
    const detailRoot = context.detailRoot;
    const saveDetail = (directory: string, value: Record<string, unknown>) => {
      if (!detailRoot)
        return { error: "Detail snapshot unavailable; use the scoped Task read and supplied attempt context." };
      try {
        const artifact = writeContentAddressedJson(detailRoot, directory, value, { pretty: true });
        return { path: join(detailRoot, artifact.ref) };
      } catch {
        return { error: "Detail snapshot could not be saved; use the scoped Task read and attempt-start context." };
      }
    };
    const detail = saveDetail("decisions", {
      binding: context.taskBinding,
      resourceVersion: known?.resourceVersion,
      ...full,
    });
    // Independent assignments change without changing the owner's large input.
    const createdDetail = saveDetail("created-assignments", { binding: context.taskBinding, createdAssignments });
    // Use compactRelated only when it fits within the 800-byte related budget;
    // otherwise preview full.related directly so every emitted JSON pointer resolves against coverage.detail.
    const relatedForBrief = bytes(compactRelated) <= 800 ? compactRelated : full.related;
    const sections = previewTaskDecisionSections({ ...full, related: relatedForBrief, createdAssignments });
    // Don't expand unrelated state or a large backlog when detail is unavailable.
    const missingDetail = owner && (!owner.canReadDetail || !detail.path);
    if (missingDetail && !owner.reader) {
      sections.events = { ...record(sections.events), attemptInput: rec.events };
    }
    if (claim !== rec.events) sections.events = { ...record(sections.events), attemptInput: claim };
    const packet = {
      binding: context.taskBinding,
      observed,
      ...sections,
      coverage: {
        detail: detail.path,
        detailError: detail.error,
        createdAssignmentsDetail: createdDetail.path,
        createdAssignmentsDetailError: createdDetail.error,
        note: "Omitted /createdAssignments link into createdAssignmentsDetail; others link into detail (fallback: scoped reads). attemptInput is assigned to this attempt; pendingInput is not yet claimed.",
      },
    };
    return {
      role: "user",
      timestamp: Date.now(),
      content: [
        {
          type: "text",
          text: [
            "Task decision brief (source data). Your call request defines your contribution and authority.",
            ...(!refresh.available ? ["Task refresh failed. The fallback snapshot is not current evidence."] : []),
            ...(missingDetail && owner.reader ? [`Use ${owner.reader} for the complete events.attemptInput, starting at page 1.`] : []),
            ...(owner && rec.events.communication?.length
              ? ["Use communication in finish() only to publish or update a message. Stay quiet unless a reply is owed."]
              : []),
            taskWorkGuidance(work, owner?.canReadDetail),
            ...(rec.workload ? [taskWorkloadGuidance(rec.workload)] : []),
            ...(createdAssignments.available &&
            Array.isArray(createdAssignments.items) &&
            createdAssignments.items.length
              ? [
                  "createdAssignments lists open assignments created by this Task (separate from children); inspect exact Task evidence before closing finite work and preserve standing responsibilities.",
                ]
              : []),
            JSON.stringify(packet),
          ].join("\n"),
        },
      ],
    };
  };
}
