# Host source map

The Host contains stable mechanics and replaceable capabilities. Start at
`app-runtime.ts` for process composition, then follow the responsibility below.
External means outside the core; it can live in the same repository and process.

The Host persists work, runs bounded attempts, enforces generic controls and
exposes results. Apps and agents judge desired outcomes, acceptance and useful
next actions. Installation composition selects trusted scope and destinations.
Keep these responsibilities separate: an App's name or directory must not
select a privileged behavior in generic infrastructure.

This page maps the owning source and tests. App-specific designs belong to the
App and may be supplied as context for a change; they are not a prerequisite
for working on this repository.

## Reading order

```text
app-runtime.ts                              startup, reload, shutdown
  core/apps/registry.ts                     validated App generation
  core/events/interface.ts -> bus.ts        input admission and observations
  composition/app-inbox-runtime.ts          routing and admission recovery
    core/inbox/app-inbox-host.ts            validation, Task mapping, input results
    core/tasks/app-task-capability.ts       durable Task handoff
  core/tasks/controller.ts                  queue and bounded dispatch
    core/tasks/app-task-runtime.ts          attempt orchestration
    core/tasks/app-task-reconciler.ts       state transitions and result admission
    core/state/app-task-resource-store.ts   canonical SQLite Task records
```

Input handling ends independently of an accepted Request or background Task.
A Task attempt proposes a result; only fenced state admission accepts it.
See [Conversation handling](conversations/README.md) for the interactive path.
Interactive terminal input belongs to `may-console`, which connects over HTTP
and `/ws`. The daemon runs headless and forwards info events through its logger.
Retired `--chat` and `--console` flags fail before runtime startup.
CLI argument parsing captures one human-interface binding before choosing a
mode. Runtime, web, send and maintenance wiring carry that selection forward;
the [control guide](../../packages/control/README.md#selecting-a-human-interface)
defines precedence and the distinction between interface identity and recipient.

## Ownership and extension starting points

Paths are relative to this directory unless otherwise noted. Colocated tests
own detailed behavior; [integration coverage](../../test/README.md) protects
cross-component and process boundaries.

| Responsibility | Contract and implementation | Wiring and owning tests |
| --- | --- | --- |
| App registration | `core/apps/registry.ts`: `AppDefinitionSource`; validation in `core/apps/definition-validation.ts`; file discovery in `adapters/discovery/app-definitions.ts` | `app-runtime.ts`; `core/apps/registry.test.ts` covers rejected/serialized publication |
| Events | `core/events/interface.ts` for ingress/reads; `core/events/bus.ts` for admission and bounded observation; `core/events/persistence-policy.ts` classifies live-only observations | `app-runtime.ts` creates the interface; `daemon-events.ts` attaches persistence/subscribers; colocated interface/bus tests and `event-delivery.test.ts` |
| Input admission | `core/inbox/app-inbox-host.ts`, `core/state/app-inbox-store.ts`, `core/state/app-event-admission-store.ts`; frozen routes and durable input identities | `composition/app-inbox-runtime.ts`; inbox admission, routing and failure tests |
| Conversation | `core/tasks/task-communication.ts`, `core/reads/conversation-context.ts` | Common Task attempts and communication tests |
| Conversation state | `core/state/conversations.ts`, `core/state/conversation-requests.ts`, `core/state/conversation-task-turns.ts`, `core/state/conversation-outcomes.ts` | Shared database; colocated state tests plus inbox integration tests |
| Atomic Task attachment | `core/state/inbox.ts`: `admitTaskInput()` | `core/tasks/app-task-capability.ts`; `core/state/inbox.test.ts` |
| Atomic input completion | `core/state/inbox.ts`: `completeTaskInput()` projects an exact Task answer; Conversation Request closure belongs to common fenced Task settlement | `core/inbox/app-inbox-host.ts`; `core/state/conversation-requests.test.ts` and `core/inbox/app-inbox-host.test.ts` |
| Task definition preparation | `core/tasks/runtime-definition.ts`: descriptors, seed authority and project read models | Publication/rollback stay in `core/tasks/app-task-runtime.ts`; [Task lifecycle reading path](core/tasks/README.md#trace-one-task) |
| Task dispatch | `core/tasks/controller.ts`, `core/tasks/queue.ts`; `core/scheduling/host-capacity.ts`; `core/tasks/app-task-recovery.ts` | `core/tasks/app-task-runtime.ts`; controller/queue/recovery tests |
| Task transitions | `core/tasks/app-task-reconciler.ts`, `core/tasks/app-task-state.ts`, `core/state/app-task-resource-store.ts` | `core/tasks/app-task-runtime.ts`; reconciler/resource-store, cancellation and restart tests |
| Agent/workflow/session backend | `core/tasks/execution.ts`; `adapters/executors/` | `composition/task-execution.ts`; adapter and Task runtime tests |
| Named executor | SDK `TaskExecutor` / `TaskAttempt`; [`Codex goal executor`](adapters/executors/codex/README.md) | Executor map in `daemon-agents.ts`; executor and Task runtime tests |
| Task workspace | `core/tasks/workspace.ts`; `adapters/workspaces/git.ts` | `composition/task-execution.ts`; workspace and Task runtime tests |
| Timing and observations | `core/scheduling/timer.ts`; [`App schedules and observers`](adapters/producers/README.md) | `composition/app-inbox-runtime.ts`; timer, schedule and observer tests |
| Canonical reads and optional reports | `core/reads/app-read.ts`, `core/reads/reporting.ts`; `adapters/reporting/` | `composition/reporting.ts`; read/reporting and runtime tests |
| Fixed Host upkeep | `modes/maintenance.ts`, `composition/reporting.ts` | Database retention, liveness and metric sampling; App schedules own configurable duties |
| Human interfaces | `transport/`, `http/`; root `packages/control`, `packages/terminal`, `packages/webui` | `interface-startup.ts`; transport and process/browser tests; [control guide](../../packages/control/README.md) |
| Agent/tool loading | `agent-loader.ts`, `loader/`; bounded execution under `../lib/` | `daemon-agents.ts`; loader and agent-execution tests |

`app-source-release.ts` captures the source used by a generation. Private workers
enter through `composition/workers/task-admission-process.ts` and `composition/workers/task-attempt-process.ts`.
Git and filesystem captures share the non-source path policy: directories such as
`archive/`, `generated/`, `reports/`, `evidence/`, `workspace/` and `node_modules/`
are omitted wherever they occur in captured source. Authored definitions, skills
and supporting files must stay outside excluded paths. Skill roots and their
filesystem links are validated after filtering; invalid captures cannot replace
accepted source. New captures use the `definitions-v6` cache identity and the
existing manifest schema. Startup continues to use an accepted older capture
until an explicit reload. Releases are retained for captured readers and rollback;
automatic pruning is deferred.

Task context is assembled in `core/tasks/app-task-context.ts`; shared App summaries live in
`app-dependency-catalog.ts`. Runtime persistence primitives are under `../lib/db/`;
transcripts/artifacts are handled by `../lib/persistence.ts` and `../lib/artifacts.ts`.
For hosted sessions, context preparation and workflow execution, follow the
[execution source map](../lib/README.md).
Component guides cover [inbox](core/inbox/README.md), [Tasks](core/tasks/README.md),
[state](core/state/README.md), [scheduling](core/scheduling/README.md), and
[composition](composition/README.md).

## Adding a capability

1. Start with its existing contract and one implementation in the table.
2. Add the implementation and focused tests beside that capability family.
3. Select it with an ordinary import in composition; own activation and cleanup.
4. Verify its failure or absence leaves unrelated work and accepted state correct.

Core imports contracts and foundational helpers; composition selects concrete
adapters and conversational handlers. ESLint protects this direction. Executor
adapters may import lifecycle types, but cannot import Task runtime or
store mutation implementations. The persisted executor/recovery identity lives
beside the small `core/tasks/session-binding.ts` contract. Task claims select their capacity lane from trusted input origin.
Input admission itself consumes no worker capacity.

Internal loaders import their owning modules directly so configuration,
local tools, and registry publication remain cycle-free. The public SDK and control exports
remain the App/client boundaries. Database callers import the owning `../lib/db/` modules directly: connection,
sessions, workflows, notifications or evaluations.

Use typed calls for local reads, execution and atomic transitions. Use events
for meaningful inputs/changes and independent observers. App-owned prompts,
workflows, observers, schedules and acceptance stay in the owning App.
A new implementation does not require a universal adapter, manifest or lifecycle.

Recovery uses one rule: establish the Task's ownership, finish old execution
cleanup, and continue through an ordinary attempt with the available evidence.
The durable Task's exact attempt/session relationship authorizes its recovery.
A missing copied binding or missing/unreadable metadata, transcript or checkpoint
does not create a different recovery policy. Readable ownership conflicts still
block cancellation and cleanup, even when other metadata fields are damaged.
Standalone session recovery needs valid metadata when no retained Task supplies
that authority.

Startup and Task recovery use `../lib/session-cleanup.ts` to admit cleanup,
confirm execution exit and drain descendants before changing markers or releasing
work. Scanners discover candidates; missing or terminal history does not prove exit.
Startup resolves SQL or readable file scope through the retained attempt using
indexed lookups. A file copy must resolve to the attempt's exact session;
helpers and prior workflow steps additionally need their independent SQL session
association. Without it, startup leaves cleanup pending instead of treating a
copy as ownership. The shared admission checks readable binding conflicts and returns only validated lifecycle metadata.
Inherited helper scope does not own the Task attempt: a helper still needs valid
metadata for its own cleanup. Missing standalone history likewise stays pending
until there is an ownership source. No cleanup path writes unchecked history to SQL.
Startup may overlap its recovery worker. It preserves a live owner's markers
and defers aggregate orphan cleanup while any execution cleanup remains pending.
This may delay stale projections; it avoids inventing a second ownership rule.
Cancellation remains a request to the manager, followed by the same cleanup
confirmation. Cleanup itself writes no result and makes no Task decision.

The Host preserves accepted Task results and surviving history, and discloses
missing or damaged evidence in the existing attempt context. It reconciles valid
session lifecycle fields; it leaves unreadable metadata and retained results
untouched rather than inventing an old completion. The App decides whether to
inspect effects, redo work or seek help. Starting an attempt does not authorize
replay of an arbitrary external effect; idempotency belongs at its operation.

Confirmed cleanup can settle a stale running SQL session projection even when
its metadata is unreadable. Its end time records that confirmation, not a
reconstructed historical finish; retained terminal facts, outcomes and result
descriptors remain intact. A surviving result must not be replaced by a
synthetic outcome or a new completion event. Later startup sweeps use the same
retained attempt/session authority and conflict checks, so preserving damaged
history does not repeatedly select the stopped execution as running.

Cancellation only signals a managed invocation. While the manager retains that
invocation or its joined helper cleanup, recovery leaves the live marker and
old Task claim intact and reports the pending cleanup. The existing recovery
path may retry after cleanup finishes; this uses no additional polling loop.

Cleanup must succeed before the replacement claim commits. Readable detached
process references and active markers remain liveness evidence even if a
lifecycle label is terminal or unreadable. Keep exited process evidence distinct
from missing evidence: a PID-only fallback cannot override an instance mismatch
for the same PID. Legacy detached records use the existing process-start check
with their session start time; a reused PID does not establish a live owner.
Without usable identity or timing, legacy PID evidence remains conservative. Ownership conflicts, live external
execution and failed drain leave the old claim in place. Use the
original attempt generation for session ownership even when the Task requirement
has changed. Rebuild the recovery context after cleanup so the replacement
receives the same retained evidence on startup and controller paths.

## Contract references

Keep behavioral detail and change status with their owners:

- [App definitions](../../packages/sdk/src/app.ts): public registration, input,
  Task mapping, schedule and observer declarations.
- [Task and workflow results](../../packages/sdk/src/workflow.ts): the public
  execution context and returned decisions.
- [Control guide](../../packages/control/README.md): event admission, typed
  reads and resource controls.
- [Conversation handling](conversations/README.md): saved communication state
  and its relationship to Task execution.
- [Offline operations](../../scripts/operations/README.md): stopped-state maintenance and contract conversion.
- [Verification](../../test/README.md): portable contract coverage and explicit
  installation checks.

Use the source map above for the lifecycle and persistence owners. Include
external requirements in a work item's context when the change spans an App;
do not make these entry points depend on that App's name or manual location.

`host.handler_result_invalid_count_1h` observes final result rejection every
15 minutes without a default alert. Compare a fresh sample with retained Task
attempts finishing in `[measuredAt - 1h, measuredAt)`: `sampleSize` counts
completed, interrupted and failed attempts; only failed `HandlerResultInvalid`
attempts count toward the value. Check up to three recent references in the
sample note against attempt history. A later accepted retry does not erase a
rejection or prove fulfillment. Admission failures and validation mistakes
corrected before settlement are not rejections. Overlapping samples are not
additive. Zero requires exposure; an idle check records no exposure, while a
source failure emits `metric.measurement.failed`. Check freshness before using
an older sample. Keep existing monitoring until this comparison succeeds.

Routine Task checks increment bounded counters instead of publishing Task updates
or timing without an attempt. Private workers return those counts with their result;
the existing sampler records `task.skipped-check-rate` every five minutes. Its
checks/minute value uses the actual elapsed interval; evidence retains raw counts
and three recent exact Task references. Sampling creates no event. The metric
has no default alert; Apps can calibrate a rule using ordinary metric evaluation.
Unsampled counts may be lost on restart or worker loss; these are activity samples,
not an exact audit. A skip can preserve a valid wait or recover state; its rate
is not a measure of waste, progress or model tokens. Metric evidence exposes the
existing calculation at the selected cut alongside raw samples, so reviewers can
understand a smoothed alert. Actual recovery transitions and attempt timing remain evidence.
Passive diagnostics use the Event bus record-only marker: interested subscribers
still receive them, but they do not require a new worker. The originating failed
publication keeps its own delivery status. Observer failure notifications track
changes within the current runtime; repeated failures refresh readable health,
success clears the episode, and failed publication retries on the normal cadence.
Resource observers also deliver unchanged values to new exact Conditions.

Metric collection records `metric.source-query-worst-ms`, the maximum elapsed
duration of direct SQL sources actually attempted in a pass. It includes failed
sources and connection/preparation/read/close time, excluding command sources,
sample writes and between-source yields. One sample retains attempted/failure
counts and up to three slow source references in a 4,000-character note. Available
masked query identities and timestamped plans come from existing diagnostics;
collection does not run another query or EXPLAIN. Plan capture still starts at
1,000 ms and is optional. No SQL means no sample, not zero. A lower later pass
does not prove an earlier slow source ran again or was repaired.
The Host supplies no alert rule and preserves App calibration or retirement.
Apps select thresholds through ordinary metric definitions and receive existing
breach/recovery transitions. SDK comparisons include `<`, `>`, `<=` and `>=`;
`above`/`below` remain strict aliases and omission defaults to `<`.
