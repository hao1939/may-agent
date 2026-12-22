# Task lifecycle

This directory owns one execution lifecycle for every Task: queue work, claim a
bounded attempt, check its proposed result, commit facts and release execution.
Conversation is a Task's human-facing role. Apps define meaning and acceptance;
composition supplies handlers. The assigning App, parent or human owns closure.
An accepted outcome leaves the Task open for later relevant input. Unfinished
work retains its input and facts and retries with backoff or an exact wait.

Read in this order:

1. `app-task-capability.ts` is the private entry point used by Host composition.
2. `controller.ts` and `queue.ts` select ready work under shared capacity.
3. `attempt-runner.ts: runTaskAttempt()` claims work; `runClaimedTask()` prepares
   its workspace, opens one attempt around `executeTaskHandler()`, then settles
   the returned report. `attempt-execution.ts: runTaskExecutorAttempt()` owns the
   shared Task context, lease renewal, event observation and cleanup. Agent,
   workflow and registered-executor handlers use that open attempt.
   `dependency-admission.ts` admits typed delegation and recovers exact waits.
   `app-task-runtime.ts` installs controllers and wires routes; `runtime-definition.ts`
   prepares App descriptors and binds their existing state authority.
4. `app-task-reconciler.ts` checks identity/revisions and applies state transitions
   through [`core/state`](../state/README.md).
5. `app-task-recovery.ts` schedules recovery; `startup-recovery.ts` checks
   retained session eligibility. `adapters/executors/session-recovery.ts`
   preserves session facts and drains orphaned execution before safe redo.

`app-task-state.ts` defines persisted Task facts. `app-task-store.ts` provides
snapshot/mutation helpers, not another database authority. Context, Conditions,
event emission and output-path helpers live beside their lifecycle callers.
`execution.ts` and `workspace.ts` are private contracts; concrete implementations
live in `adapters/` and `conversations/`, selected in `composition/task-execution.ts`.

Git Apps can return `false` from the pure `tasks.refreshAgentRemote(task)`
policy for direct managed work that can start from local refs. Both admission
and preparation still require an isolated worktree and enforce capacity and
lineage. This is not a retry on a stale copy after an error. The owner must
verify current upstream state before relying on it. Workflows, registered
executors and the default direct path keep their existing refresh rules.

`tasks.ownerRetry: true` binds `task_retry` only to the App-local owner in a
direct managed Task, not to helpers or workflows. Use `task_inspect` to read
the target's exact App, Task, generation and resource version. The running
owner may requeue another exhausted Task in that active App. A durable control
receipt permits one owner renewal per target generation, not per caller.
Replay of the same request returns the original receipt. The ordinary retry
policy then applies. A second exhaustion needs operator attention. Requeue
is not completion: verify the outcome and outstanding caller returns.

### Assignment model-call fuse

The Host reserves up to 1,200 managed model calls per outstanding assignment,
before starting each model stream. The owner and nested agents share the same
counter and Task attempt number, whether called directly or through workflows.
Workflow steps without model calls spend nothing. Provider-internal transport
retries and models run outside the managed runtime are not counted.

Automatic retries, continuations, waits, restart, new messages and partial
answers do not renew the allowance. Full convergence with no outstanding input
waits resets it. A standing Task that never fully settles can therefore hit the
limit across many scheduled reviews. Existing installations start counting at
upgrade; historical usage is not charged retroactively.

The next model call stops the attempt with `ModelCallLimitExceeded` and sends
the Task to attention, even under unlimited automatic retries. The caller's
input remains unanswered. This is an execution stop, not a judgment about the
goal. Neither the worker nor its workflow requests review or manages renewal.

Set `MAY_TASK_MODEL_SUPERVISOR=deputy/lead` to select an existing App agent.
The controller submits each stop to that agent for a bounded, read-only
decision. Approval automatically requeues the same assignment with one fresh
block, only if the reviewed generation, version and stopped attempt still
match. The stopped attempt retains the reviewer, session, reason, decision
and actual outcome (resumed, declined or stale) even after operator retry. Each subsequent
stop requires its own decision; ordinary `task_retry` cannot renew the limit.

Declined, stale, interrupted or unavailable review leaves the Task paused and
posts a notice to the configured human Conversation (`CONVERSATION_APP` and
optional `CONVERSATION_ID`). The supervisor's own App goes directly to the
human. Recovery retries an undelivered notice with the same message key, not
the model decision. Without a configured destination, delivery stays pending
and reports an error. Conversation acceptance does not prove external transport
delivery. The operator can retry a paused stop through the control socket.

## Worker supervision

Execution adapters enforce the effective App `tasks.maxAttemptMs`, their bounded
executor defaults, or supported ongoing native goals. The parent process adds no
fixed attempt lifetime: a valid three-hour or unlimited native attempt must not
be cut short by an unrelated process ceiling. Private IPC heartbeats run every
30 seconds, including during worker preparation. Five minutes without a heartbeat
requests termination, then forced termination after five seconds. Capacity stays
reserved until the worker's exit is observed. A heartbeat proves process
responsiveness; it does not judge domain progress or accept a result. Executor
operation deadlines and native liveness checks continue to bound external waits.
Startup recovery separately retains its ten-minute process limit.

## Coordination dispatch

Trusted coordination and human work share the existing foreground capacity.
When both compete, prefer at most two human dispatches before a coordination
turn, at both App selection and shared controller-Host acquisition. Background
dispatches do not reset that count, and peeks or repeated wakes spend no turn.
Normal priority and promotion still apply within each eligible class; a label
or high priority never grants coordination eligibility.

An App may declare one `tasks.coordination` policy with an exact Task ID,
workflow and `maxAttemptMs` from 1,000 through 120,000. It selects an ordinary
App-created Task assigned to the App's responsible agent; the Host never creates
that Task. Missing creator provenance, child-created work, executor changes or
a different workflow do not grant eligibility. Preparation requires an available
`workspace: "shared"` workflow, and the worker rechecks that contract before
workspace preparation. The installed timeout is a hard ceiling even if the
workflow exports a longer default.

This is process-local scheduling preference, not a durable queue or execution
permit. It resets on controller restart, does not preempt running work and
gives no wall-clock, multi-runtime or delivery guarantee. App pause, current
eligibility, workspace prerequisites and execution permissions still apply.
A one-place Host interleaves attempts and does not invent an extra slot.
Apps own the bounded workflow, useful triggers, unchanged-pass coalescing and
acceptance. The rule creates no extra place, budget or Task-control authority.

## Workload observations

`read.tasks.created({limit?, cursor?})`, or the model `tasks` action `created`,
discovers open assignments whose immutable creator is this exact App/Task.
It returns eight items by default, spans Apps and grouping parents, preserves
both App and Task identities, and excludes closed/cancelled assignments.
Follow `nextCursor`; a partial page is not the
full workload. The App's executor decides when to read and review returned work.
Older Hosts may omit this optional read; absence is unavailable, not an empty
list. Discovery uses an indexed creator read and makes no state change.

Previews and accepted-attempt identities only identify work to inspect. Read
the exact destination Task, its acceptance, Conditions, original caller route
and accepted evidence before deciding. The recorded creator may then retain,
revise, close or cancel through existing guarded controls. Grouping parents,
funding and returned input results grant no extra authority. Idle work can be
a standing assignment or an unfinished obligation; neither idle state nor
workload pressure proves fulfillment. This read creates no wake or new lifecycle;
existing input, dependency and review wakes still drive execution.

`read.tasks.workload({agent?, limit?, cursor?, inputCursor?})` supplies one bounded current-App
page. Check the installed App contract's `taskReads.workload === 1` before using
it on older Hosts. The model `tasks` tool uses `action: "workload"`; operator
control uses `app.tasks.workload` with `appId` and the same options. Reads neither
acknowledge work nor change scheduling, funding or closure authority.

Optional `unadmittedInputs` separately projects outstanding Inbox input that has
no Task link, including retained `handling` rows and non-Task waits. Leases and
future admission times do not hide demand or authorize dispatch. Both execution
Task links and legacy Task waits are excluded, as are ended inputs.
Its five-item App-scoped page uses `inputCursor` independently of
Task continuation and agent filters. It contains identities and saved admission
constraints, not input payloads or transport destinations. The receiving App's
declared agent owns admission/disposition review. Missing projection or omitted
identities require exact Inbox inspection; empty Task counts prove nothing about
received input. Reads use the same snapshot and change no Inbox receipt.

Counts describe only the scanned page. Agent filtering happens after that App
page is scanned; follow `coverage.nextCursor` and retain each observation's time
and coverage. Idle results are inspection candidates, including standing work;
they do not establish unread work, fulfillment or execution utilization. Graph
expansion is capped; an observation that exceeds the cap fails visibly and can
be retried with a smaller page. Attempt history is not loaded.

The current Host reports `assignments` as unattributed. It does not infer a
resource account from structural parents, creator labels or the selected agent.
These compatibility counts do not measure useful business outcomes or execution.

Host limits originate in the controller process. Its dispatch carries a bounded
capacity observation into the worker with its own `observedAt`; a later workload
read never makes that old observation fresh. Workers without a parent observation
report it unavailable and never substitute their private limiter. Shared
Host/recipient/current-root execution and funding fields remain unavailable after
retirement of their enforcement. Physical resource health also remains unavailable.
Missing facts establish neither spare capacity nor a denial; observations reserve
no execution slots and install no policies.

Attempt-bound reads also expose the observed queue notification-to-dispatch
interval for this Task. It includes pause/prerequisite time and lasts only for
the current controller; it is not fleet queue latency or time proven runnable.
Reads outside that attempt report queue timing unavailable. The Host observation,
dispatch interval and durable Task page retain their distinct observation times.

Set `MAY_TASK_WORKLOAD_FEEDBACK_APP` to one installed App ID to opt that App's
attempts into an agent-scoped starting observation. It is disabled by default;
the read capability remains available independently. Observation failure gives
`{available:false}` without failing execution. Workflows, their managed helpers
and native Task executors receive the same `workloadAtAttemptStart` decision
section. A later Task refresh does not refresh that observation. Use explicit
scoped reads when a decision requires newer evidence. Pressure informs methods,
priority and discretionary expansion; required work remains owed, and the
creator retains closure. This source option does not authorize App activation.

## Execution procedure and recovery

The assigned agent owns the outcome. The App declares the execution procedure;
Host claims use that workflow or executor on every attempt. A failed procedure,
an old agent fallback, partial progress or convergence cannot change it.
Workflows compose judgment through `ctx.call`; the nested call inherits
the Task context and authority and does not replace future workflow attempts.
The App decides how to use its returned contribution and publishes the result.

Successful session completion is recovery evidence for an unsettled Task
attempt. The active controller already owns settlement; a delayed notice after
settlement does not start another worker. A retained unfinished attempt without
an active controller pass can still wake for recovery. New Task input, returned
continuations and failure retries keep their existing independent wake paths.

Failures retain the same Task, pending inputs, accepted effects and previous
attempt evidence. The Host schedules retry with backoff and emits the existing
`project.task.reconciled` event. App subscriptions and metric policies decide
which failures need investigation or escalation, including failures before
workflow code runs. No Host-invented diagnosis Task or App-specific policy is
needed. Calling an agent and accepting progress do not establish repair.

Workflows and registered executors return the same result contract as agents.
`needs-agent` and `needs-owner` outputs are rejected visibly through ordinary
paced failure recovery. Code that needs judgment calls the agent directly;
results do not select execution. Saved legacy workflow handoffs resume their
declared procedure with retained inputs and evidence. Owner-stopped Tasks stay
stopped. Historical `failoverFromAttemptId` records remain readable as evidence.

## Trace one Task

```text
admitted input -> stored Task -> queue hint -> capacity -> fenced claim
  -> bounded executor -> result/facts checks -> fenced settlement
  -> accepted outcome and rest, exact wait, or retained input with paced retry

authorized owner -> close Task -> fence running execution and future wakes
```

Apps may opt in to `tasks.closeOnResult`: a pure App callback receives the exact
accepted converged result, assignment and recorded App creator. It returns a
closure reason or null. This connects an explicit App-owned ending decision to
its effect; it does not interpret convergence as fulfillment. Only assignments
created by that same App without a creating Task qualify. Task-created and
unattributed assignments keep their existing creator/operator authority.

The reconciler commits the accepted result, exact input answer and closure in
one fenced resource mutation. New input, outstanding input waits, Conditions or
reconsideration work prevent closure; the result remains accepted and useful
work remains queued or waiting. Apps must retain standing purposes and reusable
Conversation input routes in their policy. Omission retains today's idle behavior.
No additional model call, lifecycle state, polling loop or terminal-result rewrite
is involved. Conversation settlement uses the same completion result and appends
authorized Task-control effects to it; the attempt runner publishes closure
notifications from that result after the transaction commits.

The Task-blind public `run()` boundary adds one narrower Host provenance marker:
an explicit `done` may close an ordinary same-App, App-created finite assignment
after the existing input, Condition, revision, workspace and communication fences.
It never closes Conversation responsibility, delegated work, legacy executor
results, or a merely converged `TaskReconcileResult`. Public `blocked` remains a
wait and may be translated by `tasks.translateBlockedResult`; without that App
callback only the explicit lightweight facts hint (`retryAfterMs`, `conditions`,
`requests`) is interpreted. Domain `state` and `status` fields are always data.

Paired installation is required before enabling automatic finite closure for an
App procedure: existing procedures that return outer `done` for bounded partial
or exhausted iterations must first return `blocked` with continuation facts.
This Host slice does not certify or rewrite those Apps. `task-result-closure.test.ts`
and `hosted-result-settlement.test.ts` own the generic boundary.

| Stage | Follow in source | Durable authority |
| --- | --- | --- |
| Admit | `attachLoadedAppTask()` -> `core/state/inbox.ts: admitTaskInput()`; declared event routes use `admitResolvedAppTaskEvent()` -> `observeAppTaskIntent()` | Atomic inbox attachment or idempotent event admission retains the owning Task |
| Dispatch | `controller.ts` -> `attempt-runner.ts: runTaskAttempt()` (locally or in the worker) -> `claimObservedAppTask()` | Capacity limits local execution; the SQLite claim decides who owns this Task attempt |
| Execute | `attempt-execution.ts` -> selected handler via `execution.ts`; human context comes from `core/reads/conversation-context.ts` through composition | Every handler uses the same Task claim. It proposes a result without acquiring closure authority |
| Settle | `establishTaskAcceptance()` -> `completeAppTask()`, `deferAppTask()` or `failAppTaskAttempt()`; human-facing effects use `core/state/conversation-task-turns.ts` | The reconciler fences acceptance. Replies, Request updates and authorized effects commit with the Task result; unfinished input survives failure |
| Close or stop an attempt | `cancelLoadedAppTask()` -> `cancelAppTask()` closes the assignment; `stopLoadedConversationTurn()` stops the observed human Turn | Closure fences future work. Turn Stop preserves newer input. `reportAppTaskFailure()` records a worker failure report and retries; it does not close the Task |
| Restart | `recoverInstalledAppTasks()` -> `recoverInterruptedAppTasks()`; `app-task-recovery.ts` restores queue hints | Accepted Task results survive. Uncommitted execution retries the same input after ownership/cleanup checks; session output remains facts for normal execution and validation |

Waiting settlement follows one sequence in `runClaimedTask()`: fence and finalize
the workspace, validate/merge declared Conditions and admit dependencies, commit
through `deferAppTask()`, then recover already-saved feedback. Each rejection
returns through the existing unsuccessful-attempt settlement. The executor's
proposal is retained unchanged; settlement prepares its own observations.
Omitted Conditions remain the reconciler's responsibility, and a failed step
cannot accept proposed actions. Keep this ordering when extracting helpers.

Workspace preparation must succeed before any selected handler runs. Preparation
failure returns directly to unsuccessful-attempt settlement. Each result branch
then either commits that report or returns a separate rejection; it does not
rewrite the report's state and fall through to another branch. Failure diagnostics
and ordinary execution errors use `failAppTaskAttempt()`; upstream LLM provider
`429` saturation defers via `deferRateLimitedAppTaskAttempt()` without spending
`executionFailures`; stored dispositions determine immediate handoff versus paced retry.

Task context reads also finish before attempt subscriptions are acquired. A
failed role or context read leaves no observer outside the cleanup boundary;
ordinary unsuccessful-attempt settlement retains the work for retry.

The Host supplies the accepted Task snapshot before executor-selected reads.
`runtimeTaskAttempt()` attaches `task`, the assigned `events`, and one scoped
`read.tasks` capability. Workflows receive the snapshot as `reconciliation.task`;
managed and Codex model adapters share the state projection in
`task-decision-context.ts`. Model previews link omitted material to saved detail;
workflow objects remain structured data. Accepted work, Conditions, input
obligations and pending input coexist. A fresh read supplements the assigned
batch and never expands its authority. Native transports still determine which
live capabilities reach their worker; a serialized reader is not a tool bridge.

Ordinary inbox attachment publishes the existing canonical `app.task.requested`
through the persisted bus in the same transaction as Task admission and the
input return link. Its journal ID belongs to the retained trigger; its
`data.idempotencyKey` is the actual admission key. Delivery waits for commit,
then the existing exact-target worker relay can steer an active attempt. The
composition must install a persistence subscriber on that same database
connection. Raw `app.input.requested` remains App ingress and never steers an
executor before mapping or admission. Reattachment reuses accepted admissions
without publishing or changing their historical identities. Transport success
does not consume input; accepted results still determine coverage, including
explicit `inputKeys` for input arriving after the attempt-start snapshot.

The connected ownership replay in `task-communication.test.ts` distinguishes
publication from fulfillment. After an interruption, retrying the same operation
returns the original message ID. Only the answered input and its Request settle;
the other Request keeps its deadline across reopen and receives its own reply.
The owner is scripted: this tests Host admission, recovery and persisted
Conversation delivery, not model judgment or Telegram receipt.

The timed-input replay uses an ordinary App input with no Conversation
route. A scripted owner requests independent work, loses its acknowledgment
and retries the same request with a return Condition and review deadline.
One helper runs. Its return does not settle the original input: the owner
retains the deadline through restart. The Host neither invents a recipient
nor decides which work is independent.

Host attempts also supply optional `validateResult` preflight. It reuses final
change/settlement admission in a transaction that rolls back, returning a finding
without publishing effects, recording waits or consuming input. Native adapters
can correct a proposed result within their existing execution allowance. Managed
agents use the same underlying admission. Final settlement still rechecks the
current claim and state; a successful preflight is not an acceptance receipt.

`createRuntimeTaskRead()` in `reads/app-read.ts` assembles the shared Task reader.
`createRuntimeAppRead()` adapts those operations to the SDK's Promise interface.
Loaded-App access and model tools use the same implementation.

A managed `readonly` execution receives a narrowed Task tool: list, created,
workload, exact get, contract and communication reads. Its advertised schema and
invocation guard both exclude publication, apply, revision and closure. The
restriction belongs to the prepared execution, so it cannot narrow a shared
agent definition's separately authorized full tools. A review recommendation
does not acquire write authority through the built-in Task tool.

Task profiling retains dispatch identity, queue wait and total elapsed time.
Session timestamps and execution-usage records supply execution duration, prompt
preparation size and token usage. Task adapters do not duplicate those observations
with provider callbacks. Lease renewal, execution deadlines and the event-loop
yield remain execution mechanics, independent of these passive measurements.

Installation and external controls enter through `app-task-runtime.ts`. The attempt
sequence and result checks live in `attempt-runner.ts`; only the existing reconciler
applies canonical transitions. Result rejection retains unfinished work and paces its
next attempt. Queues and events help discover work, while stored Tasks, attempts
and Conditions retain it. A timer rediscovers eligible work; it does not create
a separate maintenance lifecycle. `dependency-admission.ts: recoverTaskConditions()` reads exact input
answers and selected reports, then replays them and retained external Events
through the same Condition transition. Feedback survives a missed notification;
no extra delivery queue is needed.

### One admission and reconciliation model

Admission validates and saves the input or change, including its responsible
route when handling is required, before returning a receipt. Handling runs
separately: the worker reads current requirements and facts, acts and reports.
A failed handler leaves accepted work available for the same recovery path.
A receipt confirms acceptance; the saved result establishes what was handled.
Admission and result projection persist their own bounded retry deadlines, so an
unchanged failure is paced while fresh exact evidence and unrelated obligations
can still advance. Before a Task exists, admission failure returns through the
saved typed App caller when one exists; replay must reach that caller's normal
Task consideration path, not merely emit an event or invoke a callback. Inputs
without a typed App caller retain diagnostics and retry, but do not acquire a
guessed fallback owner.

Exact Task reads expose `currentObligations` as the common, read-only account of
current timing and retained input work. `{ available: false }` means Runtime
cannot authoritatively supply this projection; it is not evidence that no
obligations exist. When available, `reviewAt` is the Task's authoritative
absolute reconsideration deadline, and `inputWaits.items` is a bounded list of
exact admission keys with input/admission correlation, per-input review timing
and Condition counts. `maxItems` and `truncated` disclose the bound: omitted
items remain obligations and callers must not infer fulfillment from absence.
App-specific policy may interpret this evidence, but does not redefine it.

To inspect an older request before its timer is due, use `tasks.get` with exact
`inputKeys` (up to eight). The canonical reader returns original `inputEvents`;
reading changes no state. An ordinary result's `inputKeys` names its complete
scope (up to 64); omission uses the saved assignment and accepted live requests,
and `[]` covers none. When `inputKeys` is explicitly supplied, the managed
agent's `finish()` contract previews only that scope with the authoritative
`resultInputKeys()` validator, including live input the agent explicitly accepted,
so invalid, stale, wrong-Task, or child identities can
be corrected within the same execution. Preview is read-only; fenced settlement
runs the same validation again against current state. The ordinary input/result
links record its answer or report. Time and Condition changes do not expand an
answer. Unselected assigned inputs remain pending. Continuation
is saved as `inputWaits[key].pending`, alongside independent waits/deadlines;
claiming reads current work instead of inferring it from previous attempts.
Agent, workflow and executor use the same result contract.

Adapters translate source-specific information at the boundary. For example,
`lib/escalation-feedback.ts` resolves saved provenance to an exact Task address;
the existing event transaction saves its wake and ordinary Task recovery handles
it. Resolution labels never choose a session to restart. Unknown ownership is
recorded as unresolved and needs intervention; no supervisor is inferred.

A direct setter can finish its small edit during admission. Metric setters
validate the exact resource and save SQL state with the event in one transaction;
later reactions remain asynchronous. A passive notification alone does not
promise work. Project comments retain recorded evidence; requiring an App work
admission at the comment interface is separate from this lifecycle. Direct
synchronous helpers and explicit fenced controls keep their existing contracts.

`project.task.reconciled` and `app.task.cancelled` also notify result readers.
Composition refreshes exact input feedback and linked Conversation observations
from those facts. `core/inbox/input-result.ts` builds `app.dependency.updated`
for both live delivery and recovery: `progress` carries selected accepted waiting
facts, `blocked` carries failure evidence, and `done` returns an answer or owner
closure. Neither intermediate fact fulfills the input. Internal workflow-to-agent
handoff does not select a failure report.

Progress and failure have independent selected references on each exact input
admission. Selecting one does not overwrite the other. The first failure is
selected automatically; `report: true` selects fresh progress on `waiting` or
fresh failure evidence on `incomplete`. Repeated automatic failures reuse the
saved failure reference. Selection revisions provide ordering within each kind;
exact attempt/revision identities deduplicate live delivery and recovery. Legacy
single-report admissions remain readable. Replaying one preserves its original
wire content and identity, including the historical `blocked` status for progress.
The observer resolves that old status from its exact source attempt; unavailable
attempts remain unclassified in `reports.unknown`. Current publications declare
their report kind, so later retention does not make their meaning ambiguous.
The retained view holds the latest
selected report of each kind, not an outbox of every intermediate update. Accepted
attempt history remains available under its existing retention contract.

The caller declares `conditions: [{ requestId, progress: "next-wake" }]` to retain
progress for its next execution, or `progress: "immediate"` to become runnable on
new progress. New request references default to `next-wake`; omission on a saved
wait preserves its choice. Historical waits and deprecated `dependencies` keep
immediate behavior. Both live `apply` and final declarations use this resolution.
An explicit changed choice takes effect even if the same choice had an earlier
receipt. It preserves observed facts, wait age, and every input's correlation to
the same Condition. Changing attention alone cannot make another input runnable.

Condition freshness is explicit. Event names (including `.state`, `.check` and
`.pulse`) do not add matching rules. A historical immutable result may satisfy a
Condition with no time boundary. For a new read, declare
`expected: { field: "state", equals: "ready", timestamp: { gte: requestedAt } }`.
The numeric `timestamp` is envelope time, identical in live routing and journal
recovery. Persistence supplies publication time when a producer omits it and
preserves valid explicit producer time. A missing envelope time cannot satisfy
the boundary. Provider `measuredAt`, sample identity and revision remain separate
expectations.

Condition recovery uses the same persisted-event loader as admission recovery.
SQL columns select bounded candidates; the saved envelope and verified complete
body supply the matching facts. The SQL `events.timestamp` is publication time,
not a replacement for saved producer time. Pre-envelope history retains its known
fields; a damaged current envelope or body cannot prove a wait. Keyed retries
also validate the saved envelope before restoring its time.

The default state/status comparison can also be combined with constraints as
`{ equals: "done", timestamp: { gte: requestedAt } }`, retaining scalar status
normalization. A named `field` comparison keeps its existing exact semantics.

SDK `observationCondition` adds the construction-time boundary and exact observer
source. Call it when requesting a new read; retain the resulting Condition when
continuing the same wait. An explicit `expected.timestamp` overrides the default,
for example `{ gte: 0 }` when retained history is sufficient. The contract read
alone creates no durable wait.

Resource schema v4 upgrades old name-dependent waits once. It writes their saved
`status.observedAt` boundary into expectations without changing Condition IDs,
generations or observations. It preserves independent waits and accepted results.
Pending settlement reports use that same boundary for unchanged waits; new waits
in those reports use upgrade time. Only resource versions and the App snapshot
revision advance. Existing numeric time constraints are intersected; an unusual
constraint that cannot be safely combined stops the upgrade and rolls it back,
identifying the declaration that needs an explicit numeric timestamp expectation.
Upgrade with the old runtime stopped and update raw App-authored waits that relied
on the retired name rule. There is no ongoing compatibility matcher.

Quiet progress updates the Condition observation without adding a Task trigger
or input obligation. Failure, answer, ordinary input and a matching explicit
Condition still wake promptly. A caller needing a partial fact declares that
Condition; a caller needing a time limit chooses Task `reviewAt`. No new recurring
timer, grace window or competing attempt is introduced. A wake schedules the
Task's declared procedure, not necessarily a model. Quiet progress becomes
available in the next attempt's wait context; it does not interrupt an active
attempt. Informational reports alone do not carry requests for help: use ordinary
Task input for an explicit action request.

Report delivery failures do not block saving an accepted answer. Saved references
remain recoverable through open Conditions; completion/closure retains normal
lifecycle behavior and does not reopen settled work to deliver historical reports.
This is not a general progress stream. Apps can still declare relevant event routes.

## Outcome and control names

| Name in code | Meaning in this lifecycle |
| --- | --- |
| Public `pending` (queued), `running`, `waiting`, `attention` | Current scheduling and execution state; independent Conditions remain visible during execution |
| Public `idle` (stored `converged`) | No current runnable work; the assignment stays open pending a declared next responsibility or owner disposition |
| `closeAppTask()` / public `closed` | Authorized owner ends the assignment against an exact accepted result; preserves evidence without certifying semantic fulfillment |
| `cancelAppTask()` / public `cancelled` | Authorized withdrawal, including during execution; preserves unresolved disposition |
| Worker result `converged`, `waiting`, `incomplete` | Scoped attempt judgments, separate from Task lifecycle and exact App input `done` |
| Turn Stop / `stopAppTaskAttempt()` | Stop the observed attempt; keep the Task and accepted Requests |

Task reads, Human Task reads, filters and displays expose this one lifecycle.
The existing persisted phase and terminal decision remain the authority; no
second lifecycle column or storage migration is needed. The compatibility
`closed` flag is derived from terminal state. App counts expose all `openTasks`,
`activeTasks` (queued/running/waiting/attention), `idleTasks` and `queuedTasks`.
Idle work stays visible in open outcome reporting. Quiet work consumes no model
polling. Configured recurrence explains the next observation; otherwise the
owner must identify a next responsibility or explicitly end finite work.
Archive means viewing ended history, without changing execution state.

Task attempt failures persist their retry deadline, backing off from 250 ms to
one hour during prolonged failure. Fresh human input still permits one new
attempt. Dispatch or storage errors before that write use `controller.ts`'s local
timer (250 ms to 30 seconds). Neither path has a failure-count stop. These timers
pace different work: a dispatch may only retry a storage operation; an attempt
may spend model tokens or perform effects. Backoff limits frequency, not lifetime
spending. The owner can revise, pause or close the assignment.
A missed Condition checkpoint reports which waits are due. It carries no "final
review" count: repeated reviews keep the declared timing, and the owner decides
whether the assignment should continue.

New work is requested through `TaskReconcileResult.requests`: the destination
App validates `input` and chooses its Task specification and executor. Workers
cannot return raw `create-task` or `update-task` actions. `unblock-task` reconsiders
an existing wait using its current generation and creator authority.
`admitTaskAppRequests()` in `dependency-admission.ts` saves and notifies delegated
input; callers declare Conditions when they need the answer. Deprecated
`dependencies` normalize to requests and immediate-progress Conditions; `app-task-inputs.ts` resumes the caller's exact saved input when feedback
arrives through its retained wait.

Parent links organize work and scope reads; creator metadata controls changes.
They neither wait for nor subscribe to child outcomes. Typed dependencies return exact input answers;
Conditions await facts. `dependsOn` remains a static execution gate, not a return
link. Workflow reconciliation receives the same saved waits as registered
executors.

Owner and worker are roles in each assignment, not agent types. The same agent
may execute assigned work and own work it delegates. Requirements belong to
the assigning owner; the worker chooses execution within those requirements.
Delegating further repeats the same dependency/feedback contract with no
depth-specific handler. Parents review and combine evidence; child success
does not fulfill a parent assignment. Internal steps need no separate Task.
The creator revises same-App and cross-App work through `tasks update` or
`TaskAttempt.reviseTask`, supplying the exact Task, observed generation and complete
App input. `task-revision.ts` uses the destination App's normal mapper and saves
requirements through existing input admission. ACK means saved, not handled.
The save preserves current execution, observed status, failure pacing, waits,
pending events and original input-answer links. It requires no session cleanup
and does not wait for another caller's answer. Status progress cannot conflict
with a spec write; concurrent spec changes still require a fresh read.

The creating Task closes a reviewed assignment with `tasks close` or
`TaskAttempt.closeTask({appId, taskId, expectedGeneration,
expectedResourceVersion, afterResult, reason})`. The workflow capability is
`ctx.closeTask`; executors and agent tools share `task-closure.ts`. The Host
binds the actor to its current running attempt, checks immutable creator
provenance and commits under one transaction. A worker cannot close itself or
another creator's work. Closing requires the exact current accepted attempt,
current versions, reconciled work and no running attempt or pending input;
stale decisions must reread. Exact replay preserves the same terminal decision.
Root assignments and historical Tasks without Task-level creator provenance
use the existing trusted App/operator controls, without guessing authority.
Worker result schemas gain no closure action. Accepted caller answers and
independent children remain unchanged by closure.

Creator identity is immutable Host metadata, `{ appId, taskId? }`, recorded at
creation. App-created work has an App creator; delegated work has its calling
Task as creator. A reference, parent link or executor name grants no authority.
The SDK exposes creator on exact Task reads; agents never supply it in updates.
Only considered, unanswered input can acquire a result link. Its original
admission and previously accepted answers remain immutable across spec updates.
Revision after an earlier answer does not open another wait; request another
answer through ordinary dependencies.

Current execution is identified by the exact attempt, independently of the
latest spec generation. Its lease, session, failure and explicit Stop remain
valid execution facts. Effects, workspace adoption and accepted results still
require the current spec. A stale result releases only that attempt, preserves
its input and lets ordinary reconciliation read the new requirements. Existing
indexed recovery covers lost queue notifications and restart. No second queue,
revision controller or compulsory same-session adoption protocol is needed.

### Adopting creator revisions

Release matching Host and SDK together. Replace executable `update-task` results
with the `tasks` tool's `update` action or `TaskAttempt.reviseTask` before returning
the result. Update App guidance and typecheck its workflows against that SDK.
The responsible App's `task` mapper must accept the complete revised input and
return desired intent; Host preserves the exact Task ID and parent.

The schema adds nullable `creator_json` to the existing inbox table. New Task
resources save creator in metadata. Historical Tasks without provenance remain
readable but require explicit offline initialization before requirement changes;
do not infer authority from parent links, executor names or input source text.
Accepted historical results remain readable. Uncommitted old output containing
retired actions is rejected and reviewed again through ordinary recovery.
This source change neither migrates installed Apps nor certifies a live rollout.

For installations predating typed dependencies, retire saved implicit waits offline using
`migrateTaskCoordination()` in `core/state` (also included by `migrateOpenTaskState`).
It replays original unfinished inputs for one review without inventing answers
from current child status. Missing input aborts conversion; accepted answers and
owner closure are retained. The old workers must be stopped.

New dependencies add work; stored waits survive omission from later results.
The agent need not repeat old requests to add another one for the same App.
Exact request reuse, duplicate detection and stale-effect fences remain; the
Host does not infer that a differently worded request replaces earlier work.

Definition preparation does not publish a generation. The runtime still owns
one publication/rollback boundary and pins execution definitions for attempts.
There is no second registry, recovery controller or state writer.

Start tests at `controller.test.ts`, `app-task-reconciler.test.ts` and
`app-task-runtime.test.ts`. Policy/context tests cover pure projections; recovery
and session tests cover restart ownership. Store transaction and reopen tests
live in [`core/state`](../state/README.md); real worker tests live in
[`composition/workers`](../../composition/workers/).

Task-owned workflows can return `TaskReconcileResult` directly, like registered
executors. Standalone helpers retain execution results. The workflow adapter
records bounded execution; normal Task admission still rejects invalid results.
A completed workflow call alone never establishes an accepted Task outcome.

`app-task-emitter.ts` exposes scoped publication and exact publication reads.
A workflow can read its original fact from `core/state/task-emissions.ts` after
losing result acceptance, then propose the same outcome from those facts.
The local effect key follows admitted work, not attempt number. It remains
App-owned; a new input on the same open Task may need a distinct key. A read
proves publication only, and same-key/different-payload writes still fail.

Publication keys encode an unambiguous tuple. Existing receipts remain readable
and reusable only when their indexed App/Task identity matches the caller.
Reads use the shared integrity-checked event loader, including artifact bodies;
a missing or corrupt known body fails visibly rather than permitting blind redo.
The fact's stored emission scope is verified before data crosses the capability.

Failure notifications use `retrying` for retained work. `retryAt` is the stored
backoff deadline, or `null` when fresh human input permits an immediate attempt.
Agent handoff remains distinct; no new retry state or scheduling policy is added.

A new rejection or handoff diagnostic replaces the current facts links;
omitting them clears that list. An execution failure alone retains prior links.
Neither transition changes the facts in historical accepted attempts.

New Task contracts omit mode and use `incomplete` for unsuccessful reports.
Historical labels are normalized only when reading retained resources/attempts;
new authoring must use the current contract. Upgrade Host and App code together.

## Retired workload accounting

Host #482 removed work-credit accounting, sponsorship, root resource accounts
and layered execution reservations. The former workload-policy installers and
withdrawal procedures are retired. SDK compatibility fields report these facts
unavailable; they do not activate accounting or block admission.

App concurrency, controller-Host capacity, bounded attempts, coordination
scheduling and workspace prerequisites remain. Workload observations inform agent
judgment; they do not create a budget, establish fulfillment or grant closure.
