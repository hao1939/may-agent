# Hosted execution source map

This directory implements hosted sessions, bounded agent calls and workflows.
It is internal Host code. Apps use `@may-agent/sdk`; control clients use
`@may-agent/control`. The [Host source map](../app/README.md) covers admission,
Task scheduling, durable state and capability selection.

## Follow one execution

```text
app/core/tasks/attempt-execution.ts      selected Task executor and context
  app/adapters/executors/managed-agent.ts
    manager.ts                          hosted session ownership and controls
      agent-execution.ts                context, instructions, tools and completion
        agent-runner.ts                 bounded model/tool loop
```

Paths beginning with `app/` are relative to `src/`; other paths are beside this
guide. `app/direct-agent.ts` also uses the prepared execution path for direct
calls. A returned session result is execution evidence; the Task reconciler
owns acceptance of Task results.

When workload policy is installed, workflows use the same paid Task authority
and local claim reservation as managed starts, including workflows with no model
helper. `workflow-tool.ts` checks actual starts and nested methods through
`app/core/state/task-budget-managed-start.ts`; it does not mint another budget or
execution place. Unbound direct execution fails closed, while saved
terminal-result reads remain free. Definition inspection is still a read of
trusted source; this is neither a code sandbox nor an online activation barrier.

## Shared preparation and Task ownership

Standalone and hosted calls format the canonical `{ prompt, data? }` assignment
through the SDK's `formatExecutionInput`. Hosted preparation also delegates
readonly tool filtering to the shared SDK. Host adapters add the current Task
context and controls; they do not define a second helper input or tool policy.
`workflow-input-parity.test.ts` and `test/integration/helper-model-parity.test.ts`
cover the assignment, effective tools, real reads and corrective finish feedback.
Provider replies in these fixtures are scripted. They verify execution contracts;
unscripted model judgment and installed App activation need separate evidence.

At direct Task workflow entry, `input.prompt` is a short invocation instruction
plus resolved output paths when declared, not a serialized Task. Use `ctx.task`
for the assignment, `ctx.input.data` for procedure arguments, `ctx.workspace`
for roots and `ctx.reconciliation` for claimed and continuing events, children,
waits and previous attempts. Migrate workflows that consume the former narrative
before upgrading. Standalone and nested calls retain their caller's prompt.

A Task binding supplies identity, fencing and background to bounded helpers.
Only the owning Task invocation receives its reconciliation tool from the
managed-agent adapter. A helper's generic `finish` returns its contribution to
its caller; it does not settle the owning Task. Invocation-specific tool bindings
are neither captured definitions nor capabilities inherited by helper calls.
Shared SDK preparation applies them after filesystem rebasing and before tool
policy and completion validation, so rebasing cannot erase a scoped capability.
Interrupted Responses recovery selects the captured completion tool by exact
name before using the legacy finish fallback; its normal schema still applies.

Session observations refresh the claim without replacing its recorded executing
process. A workflow's helper remains a helper even without a parent agent session.
The Task runtime and reconciler tests cover these ownership boundaries. Apps
decide how to interpret interrupted work using the existing Task requests and
accepted results; this shared preparation adds no recovery ledger or scheduler.
Host still has its own invocation supervision; these changes do not establish
complete standalone/Host execution convergence.

## Shared execution environment

Agents, App workflows, Task workers and native executors inherit the environment
provided by the installation. Moving work to a worker or choosing another
executor must preserve App settings, service credentials, network configuration
and tool paths, including names the Host does not recognize. Apps can add a
service or setting without changing a Host allowlist.

Use ordinary process inheritance, with explicit changes only for the execution
being started: its identity, working directory, executor configuration and
private protocol state. Task worker identity is process-local; the retired
`MAY_TASK_ATTEMPT_CHILD` environment marker is cleared at worker entry so ordinary
descendant commands do not acquire the worker's database restrictions. Native
CLI endpoint/configuration mappings remain local to their adapter.

The installation supplies access; the Task still supplies authority for an
action. Inheritance is not a security sandbox, and environment values must not
be copied into prompts, logs or diagnostic reports. A deliberately restricted
environment belongs to explicit installation/executor policy, not an inferred
permission boundary based on whether code, an agent or a worker runs the work.

The real admission and Task-worker fixtures cover unknown App settings,
synthetic credentials and empty values through definition loading, workflow
execution, Bash and native CLI descendants. They read back only those synthetic
values and keep private worker-role checks separate.

## Tool checks and completion

The Host checks declared capabilities, file-write permissions and required
results, and bounds execution and tool output. File access reports the actual
filesystem result; read pagination is an ordinary supported operation.

Required-result validation belongs to the finish capability and caller, while
Task acceptance belongs to the App's declared policy. An accepted finish ends
the invocation and fences remaining tool calls in that batch. Rejected reports
remain correctable through the existing completion boundary.

Reported lessons stay in the returned completion report and saved session
evidence. Finish does not copy them into a separate memory stream or activate
guidance. Apps own review and adoption through their existing learning workflow.

The Host does not guess invalid paths from home-directory prefixes, track
repeated reads by file name, classify transcript reads through shell-command
patterns, infer completed writes from tool names, rewrite or reject markdown
files via regex memory-poisoning/PII filters, or scan Git at completion.
Apps judge whether retained evidence meets their acceptance criteria, including
verification and committed source where required. The Host has no default
tool-guard composition or diagnostic callback; App workflow guards keep their
separate SDK/runtime path, and historical tool diagnostics remain readable.
Read and Bash output truncation limits each response; it does not prevent a
sequence of unnecessary calls from consuming the execution budget.

## Find the owner

| Change | Start here |
| --- | --- |
| Session start, active steering, stop and hosted result access | `manager.ts`; `manager-agents-tool.ts` exposes its agent tool |
| Execution exit and descendant cleanup before recovery | `session-cleanup.ts`, shared by startup and Task recovery; `tools/bash.ts` owns process-group draining |
| Model execution and tool binding | `agent-execution.ts`, then `agent-runner.ts` |
| Task context supplied to the model | `task-decision-context.ts` |
| Context compaction | `compaction.ts`; preparation connects the transform in `agent-execution.ts` |
| Workflow loading, steps and agent calls | `workflow-tool.ts`; `workflow.ts` holds internal types; `workflow-payload.ts` prepares inputs |
| Execution results and retained evidence | `execution-result.ts`, `workflow-facts.ts`, `artifacts.ts` |
| Session transcripts and metadata files | `persistence.ts` |
| Session recovery evidence | `app/adapters/executors/session-recovery.ts` |
| SQLite connection, schema and queries | Focused modules in `db/`; `db.ts` adapts Bun/Node SQLite |

| Event persistence | `db-writer.ts`; Task resource operations remain in `app/core/state/` |
| Coding tools and skills | `tools/`, `skills.ts` |
| Fixed Host upkeep | `app/modes/maintenance.ts` and `app/composition/reporting.ts`; configurable duties use App schedules |

Ordinary serving-path SQLite operations use the connection's 50 ms busy wait
without extra synchronous sleeps. Unsaved input fails to its caller; already
accepted work keeps its Event/Task identity for the existing recovery owner.
Receipt repair does not replay committed effects. Isolated Task workers retain
their bounded retry schedule. Repeatable schema/metric-definition installation
uses the separate initialization retry helper; it is not an ordinary delivery
allowance. Session/workflow artifacts remain evidence if a SQL projection fails.

Older agent JSON may contain `memoryLimit`. The loader ignores that retired field;
definitions and registry projections carry actual execution controls instead.
Context compaction and per-response output truncation keep their existing owners.

Opening a database never replaces existing state with a backup. Lock contention
uses the bounded initialization retry; damaged state fails visibly and remains
available for explicit recovery. Only an absent database without SQLite recovery
sidecars may bootstrap from a self-contained backup. A complete staged copy is
published without replacing a concurrent opener's file. If sidecars appear during
bootstrap, recheck the main file before treating them as orphaned recovery evidence.
Schema-only consumers, including maintenance and Task workers, require an existing
Host database; they never create its file or restore a backup. Restoring older
state over existing data requires offline maintenance that preserves the original
files and artifacts.

Observer facts need no consumer unless a declared route uses them. Their trusted
record-only intent is saved with the Event and restored on keyed retry and journal
recovery; it is not an App routing option or proof of delivery. Missing historical
intent stays unclassified. A failed required route is recorded as a direct-delivery
attempt, without acceptance; a failed keyed retry reopens a prior storage-only
receipt as pending and clears its acceptance fields. Storage-only fallback cannot
settle that failure or replace another consumer's acceptance. An expired failure
stays unhandled until real delivery succeeds. A timeout before any recorded required
attempt can still settle as no-work when the saved observation is inspected. App admission
acknowledges its own inspection independently, in the same transaction. See the observer-delivery,
persisted-event and worker-boundary regressions for these failure paths.

Completion suggestions stay in the saved result; they do not rewrite guidance
or enter future prompts automatically. The retired context updater,
session-digest/last-session subscribers, and unregistered file-read tracker are
removed. Historical `file_reads` and `session_digests` rows remain stored; the
project Lineage HTTP view and `/api/digest` endpoint that read them are retired.

Manager health reads describe sessions, process ownership and workflow runs.
They do not select work for evaluation. Evaluation eligibility and exclusions
belong to the Evaluation App; agent names carry no Host health policy.
The agents tool consumes the existing typed manager interface directly, with
read-only views of the agent and active-session maps.

Database callers use the focused `db/` modules directly; internal code imports
each owning module directly.

Event receipt expiry uses the saved status, publication time and TTL. Every
new publication has an App-admission marker; either marker value, or an existing
pending admission plan, establishes tracked delivery across process restart.
Legacy rows with neither retain their unknown delivery obligation. Housekeeping
marks overdue pending receipts without replaying subscribers, erasing accepted
receipts or clearing independent App admission. Existing exact-target plan expiry
and broad App admission recovery keep their respective responsibilities.

## Provider routes

Gemini's object-root projection for function schemas recognizes the final
model-name segment of provider-qualified IDs while preserving the original
argument validator on returned values.

Detailed tests live beside their source. Cross-component execution and process
coverage is described in the [test guide](../../test/README.md). External direct-execution consumers use the documented adapter in the
[script guide](../../scripts/README.md#external-execution-consumers); review
their contract before changing an entry path.

## Context timing

| Source | When read | Purpose |
| --- | --- | --- |
| `app/adapters/executors/task-context.ts` | Attempt starts | Bind the exact Task/attempt and its scoped capabilities; keep the supplied assignment, events, waits and related work |
| `task-decision-context.ts` | Managed owner entry | Record the original assignment, binding and input keys for session evidence and explicit context preparation |
| `agent-execution.ts` | Execution preparation | Combine the call instruction, explicit context preparation, skills and tools |
| `task-decision-context.ts` | Before each model call, after compaction | Refresh current Task facts and append a disposable brief with links to larger detail |

The managed adapter supplies the owner's decision provider alongside its
invocation tools. Helpers inherit scoped Task facts, not that provider or its
reader. The session source is telemetry, not a rendering policy. The SDK uses
the caller's default prompt when a preparer returns the original assignment
unchanged, and preserves a distinct rendering. Neither replaces the receipt.

The decision brief supplies claimed and continuing events separately from
unclaimed input, plus waits, children, the installed App catalog and prior
attempt evidence. Its existing content-addressed detail replaces the temporary
input spill file. If the owner lacks a file reader or the snapshot write fails,
inline the claimed batch up to 8 KiB. For larger batches the owner receives
`read_assigned_input` even if the detail write fails. It reads only the fixed
claim in bounded pages, including events without input keys. `task_inspect`
can retrieve individual admissions but not that entire batch. The brief uses
the reader bound at entry rather than measuring the claim again on every turn.

A refresh failure keeps the last successful read, or the attempt-start snapshot,
with its scope and failure visible. A generation mismatch does not substitute new
requirements into the old attempt. Reading a message does not acknowledge it;
result admission still checks current authority and accounts for handled input.
The brief does not accumulate in the saved transcript. The source guide describes
these existing roles; it does not introduce another context store or controller.

Pi's provider context carries instructions and tool declarations in system
messages. `restoreAgentMessages` restores prior work under the current
invocation's instructions and tools, including transcripts saved before this
format existed. `compaction.ts` replays system messages without summarizing
them; only conversation history becomes a lossy summary. Provider integrations
read the effective prompt and tools with Pi's transcript helpers. Progress and
returned execution history continue to expose work messages, not system setup.

### Managed transcript storage

A Task is the goal. A Pi session is its saved history. An attempt is one
bounded run. `sessionId` remains the individual Host execution reference;
`piSessionId` identifies the native session. Managed Task owners resume by
default within an approved shared-retention scope. Without `tasks.piSession`,
each execution stays independent in `sessions/<executionId>/session.jsonl`.
Standalone and Gym formats are unchanged.

The installed App grants the scope. No chooser is needed for resume:

```ts
piSession: {
  scope: "review",
  retention: "session",
}
```

An optional `choose` callback can request `"resume"`, return `"reset"` to
start a new reusable session, or return `undefined` to opt a Task out of
sharing. Omitting the callback is different from returning `undefined`.
There is no automatic reset schedule. The App may follow an agent preference
in its accepted result or apply rules to the current claim.
The agent cannot select a file or grant access. Change the installed scope
when access changes. Only an exact, settled predecessor
can resume. A sessionless failed retry cannot bypass cleanup of a live owner.
Custom preparers, communication and oversized or truncated claims stay fresh.
New observations enter the Pi user message. The current Task brief restores
them only if compaction drops that entry. Assignment, continuing work,
settlement and authority still refresh on each provider call.

For this opt-in only, `pi.jsonl` is one native file with a hard link in
each participating execution directory. Execution reads expose only the
byte range recorded in that directory's `meta.json`. Earlier entries remain
on disk until the last link expires. Use only on filesystems supporting
hard links and where the whole session can share retention and access.
Anyone with direct filesystem access to a link can read the whole session.
Never use this for independently expiring or differently scoped inputs.
Reset creates a separate file without deleting earlier evidence.

The default loop uses Pi's `Agent` and `SessionManager` directly. May
prepares the current tools, stops the turn on accepted finish and redacts
before appending through `createManagedTranscript`. The SDK still decides
when and how to compact. Its summary and context edits go into the native
file, not a separate rolling snapshot. An empty retried answer remains
audit evidence even when Pi omits it from model context.

Normal completion and crash recovery both seal the invocation's byte range.
Live and restarted results for shared files use the same bounded audit tail.
Readers skip malformed lines without repairing or rewriting the original.
Audit readers unwrap native message entries or accept legacy role records
without opening files for write. HTTP `rawLine` is the physical line including
the header in the count; `raw` is the actual line and `parsed` exposes the
message for existing tool-result consumers. Never use the compacted model
projection to reconstruct historical actions.

An accepted `finish` ends the invocation through Pi's `finishTurn` hook. Tools
remaining in that assistant batch are blocked, and queued steering or follow-up
input remains available for a later invocation. A rejected finish remains
correctable in the current invocation.

When reading a finish receipt, prefer the admitted canonical output. Otherwise
interpret a flat Task `state` only when `status` is absent. An explicit
`status: "blocked"` remains a checkpoint even if the caller also sent a Task state.

## Agent cooperation tools

`manager-agents-tool.ts` offers bounded `call` and `fork` using a `task`
description, optional context files and success criteria.
A fork remains owned by its live caller. Durable outcomes use App Tasks.
Call and fork resolve helper definitions from the owning Task's captured catalog
when present, falling back to the registry for uncaptured names and direct
sessions. App-boundary checks use that same resolved definition. Replacing or
unregistering a captured name cannot silently change an attempt's helper or its
App ownership. The caller's accepted definition still controls caller authority.
`sessions` returns full session IDs usable by `peek` and permitted `cancel`
operations; only display text is shortened.

Use `agents({ action: "follow-up", sessionId, content })` to correct that
running helper. The manager verifies live caller ancestry and matching Task
attempt bindings, then queues literal input through existing steering. It does
not interpret skill commands, restart a finished helper, extend its allowance,
or create another Task. Acceptance means queued for consideration: inspect the
returned contribution before claiming the correction was handled. Cancellation
and the finish boundary can still end execution before queued input is considered.

This updates the caller's instructions for one helper. Requirement changes that
must survive failure belong in durable Task input. Existing Task feedback already
notifies active helpers; callers do not need to forward every update manually.
Tool parameter types are inferred from their schemas so model discovery and
implementation share one contract.
