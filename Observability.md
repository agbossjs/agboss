# Observability

Observers see an application's executions: their start, pause, resume, end and failure, the
requests refused before an execution, and the node events — agent, router, tool, model, knowledge
base, guardrail, action, channel and judge start / end, outdated values, truncated
launches. They are registered, not discovered: only `@Observer` classes listed in
`@Application({ observers: [...] })` are called (#261, #1343) — the one place, never in `@Workflow`;
one instance each, for every execution of the application, child executions included. Tracing is vendor-neutral OpenTelemetry
(`createApp({ tracerProvider })`, [Tracing](Tracing)); observers are for everything else (metrics, your own tracer, audit). What the
framework itself writes is its [log](#the-frameworks-log).

## Every event

One event object per hook, plain data — never the framework's internal state (the full record of
an execution is `result.record`). Every execution event extends `ExecutionEvent`:

| Field               | What                                                                          |
| ------------------- | ----------------------------------------------------------------------------- |
| `executionId`       | unique per execution, the same after a resume (`result.executionId`)          |
| `parentExecutionId` | the execution that launched this child (#263); `undefined` at the root        |
| `rootExecutionId`   | the root's id; the execution's own at the root                                |
| `threadId`          | the conversation                                                              |
| `tenantId`          | the tenant it works for (`"default"` when it names none)                      |
| `workflow`          | a `WorkflowRecord` `{ name, version, startedVersion, configHash }` — no class |

A node event (`NodeEvent`) adds `step`, a `StepRecord` — the serialized `executionContext.step`:
`component` (a `ComponentRecord`, no class), `nodeId` (`critic-agent#2` for a copy), `visitNumber`,
`copyNumber`, `itemIndex`, `idempotencyKey`, `callId` (during a tool call), `toolLoopIteration`,
`validationAttempts` ([Join keys](#join-keys) below). An observer interested
in one workflow or agent says so in the decorator — `@Observer({ workflows: [SupportWorkflow], agents:
[CriticAgent] })` — and its hooks receive only those events; otherwise it filters by name, taken
with `nameOf(C)` (any AGBoss-decorated class; an undecorated one throws `ConfigError.Component`):
`event.step.component.name === nameOf(CriticAgent)` — never by parsing `nodeId`.

### Join keys

Every event, record and trace joins the declarative snapshot of [`agboss describe
--json`](CLI#the-declarative-snapshot-268) without generating code back into TypeScript (#268 S92 /
S93) — for analytics over Langfuse and `ExecutionRecordRepository`, OpenAPI generators, or checking
a checkpoint against a release:

| Key                                      | Where                                                         | What                                                                                                                                      |
| ---------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `configHash`                             | `event.workflow`, `executionContext.workflow`, records        | the one key of the workflow: the fingerprint of its config, flow and every text its models read                                           |
| `component.kind`                         | `event.step.component`, `finish`, errors, handled errors      | `ComponentKind`, stored as the decorator's kebab-case name (`agent`, `external-task`, `channel-interpreter`, …)                           |
| `component.promptHash`                   | the same                                                      | the hash of what its model is told (an agent's instructions, a model router's prompt and routes); `undefined` without a model             |
| `component.schemaHash`                   | the same                                                      | the hash of what it reads and writes (`input` fields, `output`), each DTO by its JSON Schema's hash; `undefined` when it declares neither |
| `step.toolLoopIteration`                 | `event.step`, `executionContext.step`, `record.pauses[].step` | an agent's model call in the visit, from 1 — during the call and the tool calls its move asks for; `undefined` elsewhere                  |
| `step.validationAttempts`                | the same                                                      | the step's answers and tool arguments that failed validation so far, each sent back to the model                                          |
| `visitNumber`, `copyNumber`, `itemIndex` | `event.step`                                                  | the visit, the copy and the item of a launch (#273)                                                                                       |

A branch's outcome — `BranchStatus` and, under a quorum, `BranchVerdict` — is in `result.launches`
and `onQuorumDecided`, joined by `nodeId`, `copyNumber` and `itemIndex`. `toolLoopIteration` is not
part of `idempotencyKey` (#335): the key's format is unchanged.

```ts
import { Observer, type ModelEndEvent } from "@agboss/core";

@Observer()
export class JoinKeyLog {
  onModelEnd(event: ModelEndEvent): void {
    const { configHash } = event.workflow; // describe --json: workflows[].configHash
    const { name, promptHash, schemaHash } = event.step.component; // workflows[].nodes[]
    const iteration = event.step.toolLoopIteration; // 1, 2, … within the agent's visit
    console.info(configHash, name, promptHash, schemaHash, iteration, event.costUsd);
  }
}
```

## The hooks

An observer is a class with `@Observer({ name?, description?, workflows?, agents?, includeShadows?, deps? })` and a
method per hook it wants; every parameter is typed by its event, no `implements` is needed
(`ExecutionObserver` is the type of all the hooks, each optional). Listed in `@Application({ observers })`, it is checked at assembly: a
misspelled `on…` method is `[observer.unknown-hook]` with the hook it meant, a class without
`@Observer` is `[observer.not-an-observer]`, and two with one name are `[observer.duplicate-name]`
(the name is the class name in kebab-case unless given). `workflows` / `agents` pass only the events
of those workflows / agents; app-level events (no workflow or agent) go to an observer without that
filter, and a standalone `@Tool` call through an `@McpEndpoint` has no `agent`.

A shadow of an online experiment (#1665, `ExperimentMode.ShadowMirror`) is a dry run that mirrors a live execution. An
observer is told of none, so what it posts to a webhook or an alert is about real work; with
`@Observer({ includeShadows: true })` it is told of them too, and each of their events has `isShadow: true`. The
framework's own metrics and traces always have them, marked: `is_shadow="true"` on `agboss.instance.executions.ended`,
`agboss.is_shadow` on the first span.

| Hook                                                  | Payload                                                                                                                                                         |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onExecutionStart`                                    | `ExecutionStartEvent` (the common fields)                                                                                                                       |
| `onExecutionEnd`                                      | `ExecutionEndEvent` (`finish`: a `ComponentRecord`, `output`, `spend`)                                                                                          |
| `onExecutionPause` / `onExecutionResume`              | `ExecutionPauseEvent` (`pending`) / `ExecutionResumeEvent` (`reason`, `decision`, `actor`)                                                                      |
| `onExecutionError`                                    | `ExecutionErrorEvent` (`error`)                                                                                                                                 |
| `onExecutionRejected`                                 | `ExecutionRejectedEvent` (`operation`, `threadId?`, `tenantId`, `code`, `message`)                                                                              |
| `onAgentStart` / `onAgentEnd`                         | `AgentStartEvent` / `AgentEndEvent` (`output`)                                                                                                                  |
| `onAgentRetry`                                        | `AgentRetryEvent` (`agent`, `reason`: `InvalidAnswer`, `InvalidToolInput`, `JudgeRejected`; `attempt`, `maxAttempts`, `feedback`)                               |
| `onRouterStart` / `onRouterEnd`                       | `RouterStartEvent` / `RouterEndEvent`                                                                                                                           |
| `onToolStart` / `onToolEnd`                           | `ToolStartEvent` (`tool`, `agent?`, `input`) / `ToolEndEvent` (`tool`, `agent?`, `output`, `isResultTruncated` — #336)                                          |
| `onModelStart` / `onModelEnd`                         | `ModelStartEvent` / `ModelEndEvent` (`model`, `caller`; the end: `usage` (`TokenUsage`), `costUsd`)                                                             |
| `onCircuitStateChange`                                | `CircuitStateChangeEvent` (`provider`, `from`, `to`: `closed`, `open`, `half-open`; `at`) — the application's, no `workflows` / `agents` filter lets it through |
| `onArbiterStart / onArbiterEnd`                       | `ArbiterStartEvent` / `ArbiterEndEvent` (`arbiter`, `target`, `isCode`; the end: `outcome`, `costUsd`)                                                          |
| `onRerankStart / onRerankEnd`                         | `RerankStartEvent` / `RerankEndEvent` (`rag`, `reranker`, `candidates`, `topK`; the end: `outcome`, `results`, `costUsd`)                                       |
| `onModelFallback`                                     | `ModelFallbackEvent` (the providers and models, `reason`, `error` as class and code, `caller`), once per hop, in the step that made the call                    |
| `onChannelInterpreterStart / onChannelInterpreterEnd` | `ChannelInterpreterStartEvent` / `ChannelInterpreterEndEvent` (`interpreter`, `channel`, `isCode`; the end: `outcome`, `costUsd`)                               |
| `onTtlSweep`                                          | `TtlSweepEvent` (`at`, `durationMs`, `categories`: `category`, `removed`, `notOurs`, `error`) — the application's, no `workflows` / `agents` filter lets it through |
| `onPauseTimeoutChanged / onPauseReassigned`           | `PauseTimeoutChangedEvent` / `PauseReassignedEvent` (where the pause waits and its deadlines; never its id or the assignee)                                     |
| `onRagStart` / `onRagEnd`                             | `RagStartEvent` / `RagEndEvent`                                                                                                                                 |
| `onActionStart` / `onActionEnd`                       | `ActionStartEvent` / `ActionEndEvent`                                                                                                                           |
| `onGuardrailStart` / `onGuardrailEnd`                 | `GuardrailStartEvent` (`input`: `side`, `component` (a `ComponentRecord`), the masked `text`) / `GuardrailEndEvent` (`output`: `isBlocked`, `probability`)      |
| `onChannelStart` / `onChannelEnd`                     | `ChannelStartEvent` / `ChannelEndEvent`                                                                                                                         |
| `onJudgeStart` / `onJudgeEnd`                         | `JudgeStartEvent` / `JudgeEndEvent` (`judge`, `agent`, `output`)                                                                                                |
| `onValuesOutdated`                                    | `ValuesOutdatedEvent` (step, trigger, outdated — [below](#outdated-values))                                                                                     |
| `onLaunchItemsTruncated`                              | `LaunchItemsTruncatedEvent` (step, launch, items, takeFirst — [below](#parallel-launches))                                                                      |
| `onQuorumDecided`                                     | `QuorumDecidedEvent` (step, launch, isReached, branches, group — [below](#quorums))                                                                             |
| `onCompensationStart` / `onCompensationEnd`           | `CompensationStartEvent` (step, compensated, reason) / `CompensationEndEvent` (+ status, error — [below](#automatic-undo))                                      |
| `onExecutionLeaseTakeover`                            | `ExecutionLeaseTakeoverEvent` (tenant, root, lease execution, scope key, token, holders, reason — [below](#lease-takeovers-501))                                |
| `onStepHandedOver`                                    | `StepHandedOverEvent` (step, reason, site, scope key, holder, token, observedToken — [below](#hand-overs-501))                                                  |
| `onIdempotencyRun`                                    | `IdempotencyRunEvent` (step, name, scope key, token, outcome, writtenToken, observedToken — [below](#idempotent-writes-501))                                    |
| `onToolAnswerWithheld` | `ToolAnswerWithheldEvent` (step, tool, callId, reason, scope key, token, holder — [below](#withheld-tool-answers-1763)) |

`onExecutionStart` fires at `execute` — a resume does not start it again. **It is told at least once**: a root of `app.enqueue`
whose worker died, or was given no answer by a store, before the root's first checkpoint is begun again by another worker, which
tells the start again under the same `executionId`. A counter or a billing hook that counts executions deduplicates by
`executionId`: the count of calls is not the count of executions. One that pauses (an approval on a channel) emits
`onExecutionPause` (`event.pending`: every pause it waits for, when nothing else can move — [Pauses](Pauses)); `app.resume` emits `onExecutionResume`
(`event.decision`, `event.reason`: `ResumeReason.Answered`, or `ResumeReason.Recovered` when
[recovery](Several-instances#recovery) continues an interrupted one). `onExecutionEnd` fires once,
when the execution ends at a finish — also after a resume; it has no status: a pause is
`onExecutionPause`, a failure `onExecutionError`. Cancelling a paused execution (`app.cancel`) emits
`onExecutionError` with `ExecutionCancelledError`. A running execution cancelled from another
instance (#360) emits it once, on the instance that moves it when it stops — or, when the request
ends the tree without a pass (a resume or a recovery found it), on the instance that ended it
([Several instances → Cancelling from any instance](Several-instances#cancelling-from-any-instance)). One approval: start → pause → resume → end.

## Refused requests

A request the app refuses before an execution starts or is located emits `onExecutionRejected` and
is still thrown to the caller. `ExecutionRejectedEvent` carries the `operation`
(`ExecutionOperation.Execute`, `Resume` or `Cancel`, #269), the `threadId` the request named (absent
for an `execute` without one), the `tenantId` it named (`"default"` otherwise), the error's stable
`code` and a `message` without the input values. It never carries an `executionId`: no execution
started, and another owner's is not revealed.

| Refusal                                                              | Operation                     | `code`                            |
| -------------------------------------------------------------------- | ----------------------------- | --------------------------------- |
| a thread of another owner (`ExecutionError.ThreadOwnerMismatch`)     | `Execute`, `Resume`, `Cancel` | `execution.thread-owner-mismatch` |
| nothing paused on the thread (`NotPausedError`)                      | `Resume`                      | `run.not-paused`                  |
| an unknown thread of the tenant (`ExecutionError.UnknownThread`)     | `Execute`, `Cancel`           | `execution.unknown-thread`        |
| a class that is not a start of the workflow                          | `Execute`                     | `config.not-a-workflow-start`     |
| invalid start input or context values (`ValidationError.DtoInvalid`) | `Execute`                     | `validation.dto-invalid`          |
| an exhausted budget before the first step                            | `Execute`                     | `limit.budget`                    |
| the app is stopping (`ApplicationStoppingError`)                     | `Execute`, `Resume`           | `app.stopping`                    |

For invalid input the message names the DTO and its fields (`invalid Voucher at code`), never
their values; the thrown error keeps the full message. A resume refused after a deploy
(`ExecutionError.IncompatibleResume`) is not a refused request: the paused execution is known, so it is an
`onExecutionError` with its `executionId` and thread, and it stays paused — resumable by an app
whose `onIncompatibleResume` policy accepts it.

```ts
import {
  ExecutionOperation,
  Observer,
  StepLogger,
  type ExecutionRejectedEvent,
} from "@agboss/core";

@Observer({ deps: [StepLogger] })
export class Audit {
  constructor(private readonly log: StepLogger) {}

  onExecutionRejected(event: ExecutionRejectedEvent): void {
    const what = event.operation === ExecutionOperation.Execute ? "a new execution" : event.operation;
    this.log.warn("execution.refused", `${what} refused for ${event.tenantId}: ${event.code}`);
  }
}
```

## Outdated values

A write that renews a slot of the path scope outdates the older value and everything built from it
([Path scope → At run time](Path-scope#at-run-time)). Each such cascade is **one**
`onValuesOutdated` event — never one per value, and never for a first write into a slot, so
`outdated` is never empty. `ValuesOutdatedEvent` is plain data, without any DTO value (the values
are in `result.record.outdatedValues`):

- the execution's common fields ([below](#every-event)): `executionId`, `parentExecutionId`,
  `rootExecutionId`, `threadId`, `tenantId`, `workflow`;
- `step` — the step that wrote, a `StepRecord`: `component` (`{ name, kind, promptHash,
schemaHash }`), `nodeId`, `visitNumber`, `copyNumber` (from 1), `itemIndex`, `idempotencyKey`,
  `callId`, `toolLoopIteration`, `validationAttempts`;
- `trigger` — the new value (`valueId`, `slot`, `producer`), the root of the cascade;
- `outdated` — the replaced value first, then what was built from it, each with its `reason`
  (`OutdatedReason.Replaced`, `BuiltFromReplaced`): the same set as the cascade
  adds to `outdatedValues`, each with `byValueId` = the trigger's `valueId`.

```ts
import { Observer, OutdatedReason, type ValuesOutdatedEvent } from "@agboss/core";

@Observer()
export class OutdatingAudit {
  onValuesOutdated(event: ValuesOutdatedEvent) {
    const answers = event.outdated.filter((value) => value.reason === OutdatedReason.BuiltFromReplaced);
    console.log(
      `${event.step.nodeId} wrote ${event.trigger.valueId}: ${String(answers.length)} answers outdated`,
    );
  }
}
```

The trace gets the same cascade as one "values outdated" entry under the step, with a sentence per
value (`DraftDto#1 outdated: replaced by DraftDto#2 from writer-agent`).

## Parallel launches

A branch of a launch (#273) is named by its copy id in every event and trace: the second copy of
a repeated agent is `critic-agent#2` in `onAgentStart` / `onAgentEnd` (`name`, `step.nodeId`; `step.copyNumber` 2),
in `result.path` and in `executionContext.step.nodeId`; a target listed once keeps its `name`, and
a per-item run its node's `name` with its `step.itemIndex`. Each branch adds one trace entry when it
ends, named `critic-agent#2` or `company-check-agent[3]` (its item's index), with its launch id,
`copyNumber`, `itemIndex` and `status` (`BranchStatus`, and the error's code and message when it
failed, was skipped or cancelled); a model router's launch decision adds a "launch decision" entry
with every route's P(yes).

A per-item launch whose list is longer than its `takeFirst` launches the first `takeFirst` items and
drops the rest — never an error. It emits **one** `onLaunchItemsTruncated` and a trace entry "launch
items truncated"; `LaunchItemsTruncatedEvent` carries the execution's fields (`executionId`,
`threadId`, `workflow`, …), the launching `step`, the `launch` id
(`${executionId}:${nodeId}:${visitNumber}`, the same as in `result.launches`), how many `items` the
list had and the `takeFirst` that were taken. No item values.

```ts
import { Observer, type LaunchItemsTruncatedEvent } from "@agboss/core";

@Observer()
export class LaunchAudit {
  onLaunchItemsTruncated(event: LaunchItemsTruncatedEvent) {
    console.warn(`${event.step.nodeId} found ${String(event.items)}, ran ${String(event.takeFirst)}`);
  }
}
```

## Child executions

A child workflow (#263, [Workflow as a step](Workflow-as-a-step#at-run-time)) is an execution of
its own: `onExecutionStart` once when it is first entered (a resume or a recovery that continues it
fires none), `onExecutionEnd` (`finish`, its own `spend`) when it ends at a finish, and
`onExecutionError` when it fails or is cancelled (a sibling branch's failure: `ExecutionCancelledError`) — each at
most once, by the pass that ended it (#562): an `AnyWorker` child's finish on the instance whose
worker completed its queue row, a child on its parent's instance by the parent's pass that ran it,
a remote child's failure by the parent's pass that saw it; a parent that re-enters its step after a
takeover only reads the end and announces nothing
([Guarantees across processes](Guarantees-across-processes#what-a-reader-of-the-records-should-know)). Its events
and its node events carry its own `executionId`, its `parentExecutionId` and the
`rootExecutionId` of the `app.execute` it belongs to, its parent's `threadId` and `tenantId`, and
its own `workflow`; a pause inside a child is the root's `onExecutionPause`. In traces a child is a
nested run named after its workflow under the parent's step (metadata `executionId`,
`parentExecutionId`, `rootExecutionId`, `itemIndex`).

## Quorums

Under a quorum (#279, [Parallel](Parallel#at-run-time)) each branch's trace entry also carries its
`verdict` (`BranchVerdict.Counted` with `acceptedSequence`, `Rejected` with `rejectedBy` — the
arbiters that rejected it — or `Surplus`; a cancelled branch has none). The join adds a trace entry
"quorum decided" (`launch`, `isReached`, the counted branches in counting order) and emits **one**
`onQuorumDecided`: `QuorumDecidedEvent` is a node event — the common fields and the launching `step` — with the
`launch` id, `isReached`, every branch as `result.launches` shows it (`BranchRecord`: `status`,
`verdict`, `acceptedSequence`, `rejectedBy`) and, for `.joinQuorumGroups(…)`, the winning `group`
(`agents`, `priority`). No answer values. A model arbiter's calls are not agent model calls (no
`onModelStart` / `onModelEnd`); their cost is in `spend` under `arbiter:<name>`.

```ts
import { BranchVerdict, Observer, type QuorumDecidedEvent } from "@agboss/core";

@Observer()
export class QuorumAudit {
  onQuorumDecided(event: QuorumDecidedEvent) {
    const rejected = event.branches.filter((branch) => branch.verdict === BranchVerdict.Rejected);
    console.info(`${event.launch}: reached ${String(event.isReached)}, ${String(rejected.length)} rejected`);
  }
}
```

## Automatic undo

Each undo action the framework runs by itself (#340: a failed join's finished branches,
[Rollback](Rollback#a-failed-join-undoes-its-finished-branches); an execution that ends without a
finish, [Rollback](Rollback#an-execution-that-ends-without-a-finish)) is reported by
`onCompensationStart` and `onCompensationEnd`, around the undo action's own `onActionStart` /
`onActionEnd`: `step` is the undo action's step (its key `<undone step's key>:compensation`,
`step.compensates` the step it undoes), `compensated` the step it undoes, `reason` a
`CompensationReason` (`JoinFailed`, `ExecutionFailed`, `ExecutionCancelled`); the end adds `status` (`CompensationStatus.Compensated` /
`Failed`) and, when it failed, `error`. An undo on a side path is an ordinary action step: its
`onActionStart` / `onActionEnd` only. Both kinds are in `result.compensations`.

An execution that fails (`onExecutionError`) carries them too: `ExecutionErrorEvent.compensations`
— the `CompensationRecord`s of the undo actions that ran for it, its side paths' first, then the
automatic undo of its end in the order they ran (`[]` when none ran); a failed undo is there with
`status: CompensationStatus.Failed`, and the event's `error` is then `ExecutionError.CompensationFailed`. A
child's event lists its own; a root's its own and those its end undid for a paused child.

```ts
import { CompensationStatus, Observer, type CompensationEndEvent } from "@agboss/core";

@Observer()
export class CompensationAudit {
  onCompensationEnd(event: CompensationEndEvent) {
    if (event.status === CompensationStatus.Failed)
      console.warn(`${event.compensated.component.name} not undone: ${event.error?.message ?? ""}`);
  }
}
```

## Lease takeovers (#501)

`onExecutionLeaseTakeover` tells that an instance took a tree's lease over. Like a refused request
it names no workflow and no thread — a lease belongs to a tree: `ExecutionLeaseTakeoverEvent` has
`tenantId`, `rootExecutionId`, `leaseExecutionId` (the root, or a `ChildPlacement.AnyWorker`
child's own lease), `scopeKey` and `token` (the new holder's `executionContext.fence`),
`holderInstanceId`, `previousHolderInstanceId` / `previousToken` when the lease store names the
holder whose lease expired (`ExecutionLease.takenOverFrom`), `checkpointId` (the tree's head
checkpoint, where the take reads it) and `reason`, a `LeaseTakeoverReason`: `Recovered`, `Resumed`,
`Cancelled`, `Unwinding`, `RemoteChild` or `Reclaimed`. A take is a takeover when the store names
an expired holder, and at every take of the recovery sweep, an undo's takeover, a remote child's
reclaim and a reclaim after a yield; a lease released and taken again is none, and so is a take
of work already over — a finished child, a root whose record no longer runs
([#520](Several-instances#finished-work-is-never-taken-over-520)). The same facts
are a row of the audit log, written first ([Several instances → The audit log](Several-instances#the-audit-log-501));
an observer that throws is a warning (`observer.failed`) and never reaches the takeover.

```ts
import {
  Observer,
  LeaseTakeoverReason,
  type ExecutionLeaseTakeoverEvent,
} from "@agboss/core";

@Observer()
export class TakeoverAlert {
  onExecutionLeaseTakeover(event: ExecutionLeaseTakeoverEvent) {
    if (event.reason === LeaseTakeoverReason.Recovered && event.previousHolderInstanceId !== undefined)
      console.warn(`${event.previousHolderInstanceId} lost ${event.scopeKey}; token ${event.token}`);
  }
}
```

## Hand-overs (#501)

A step that stops without failing — its lease was lost (`ExecutionLeaseLostError`), an external
system refused one of its writes (`ExecutionError.Fenced`) or the instance stopped past its shutdown
timeout (`ApplicationStoppingError`) — reaches no `.onError`, no undo and no `onExecutionError`
([Several instances](Several-instances#fencing-external-writes-471)), but `onStepHandedOver` tells
it: `StepHandedOverEvent` is a node event — the common fields and the `step` that stopped (its
`nodeId`, `visitNumber`, `idempotencyKey`, a tool call's `callId`) — with `reason`
(`HandOverReason.LeaseLost`, `Fenced`, `ApplicationStopping`), `site` (`HandOverSite.Step`, `Tool`,
`ToolInterceptor`, `Compensation`, `Branch`, `Child`: the innermost part of the step that found
it), `scopeKey` and `token` (a refused write's own), `observedToken` (the token the external system
saw, when it said) and `holderInstanceId`. One event per error and lease scope: a fenced tool call
rethrown through the agent's loop and its step is one `Tool` event. Its row of the audit log is
written first, and the lease is released — the moving call rejects — only after it.

```ts
import {
  HandOverReason,
  Observer,
  type StepHandedOverEvent,
} from "@agboss/core";

@Observer()
export class ZombieWriteAlert {
  onStepHandedOver(event: StepHandedOverEvent) {
    if (event.reason === HandOverReason.Fenced)
      console.warn(`${event.step.idempotencyKey}: token ${event.token} refused, ${String(event.observedToken)} seen`);
  }
}
```

## Idempotent writes (#501)

Each call of a step's `Idempotency.runOnce` (#500 —
[Several instances](Several-instances#the-fenced-effect-500)) is told by `onIdempotencyRun`:
`IdempotencyRunEvent` is a node event — the step that called it — with the effect's `name`, the
call's `scopeKey` and `token`, `outcome` (`IdempotencyRunEventOutcome.Ran`, `Replayed` — the stored
result came back, nothing written again —, `Joined`, `Refused` — the lease or the scope's mark
refused it), `writtenToken` (the token the result was first written under) and `observedToken`
(the newer token behind a refusal), and `holderInstanceId`. Never the result. A write that fails
for itself (a result too large, a business error) is no outcome. Its row of the audit log comes
first, in the lease's order: a refused call before the hand-over it causes.

## Withheld tool answers (#1763)

A tool ran and something failed on its answer — a PII detector, a hook after the tool, a file, a guardrail, the file store: the answer is withheld and the step goes on
([PII policies](Core-PII-Policies)). `onToolAnswerWithheld` tells it once per call:
`ToolAnswerWithheldEvent` is a node event — the agent's step — with the `tool`, the call's `callId`, the `reason` (`ToolAnswerWithheldReason`),
the lease's `scopeKey` and `token`, and `holderInstanceId`. Never the answer. Its row of the audit
log is written first; an observer that throws is a warning. The counter
`agboss.instance.pii.tool_answers_withheld` ([Metrics](Metrics)) counts them by workflow and tool:
alert on it, for each one is work whose result only the other system knows.

## Outbound calls (#505)

Each move of a step's call that leaves the system (`Idempotency.sendOnce` —
[Several instances](Several-instances#calls-that-leave-the-system-505)) is told by `onOutboundCall`:
`OutboundCallEvent` is a node event — the step that made the call — with the call's `name`,
`target` and `operation`, the intent's `status` (`OutboundCallStatus`) and `attempt` after the
move, `outcome` (`OutboundCallEventOutcome.Recorded` — the intent written, nothing sent yet —,
`Sent`, `Replayed`, `Reconciled`, `NotSent` — the recovery found it never arrived (`Reconciliation.notExecuted()`), it goes out again
—, `Unknown` — `OutboundCallError.Unreconciled`, for which the execution is held unless its workflow decides itself (#1843) (also a resend refused past
the recovery's window, #658) —, `Failed` — a definite failure (`isDefiniteFailure`, #657) —,
`Ambiguous` — `send` threw an error of unknown outcome: the intent stays pending, the next call
recovers it (#657) —, `Joined` — the same
call of this instance was made meanwhile, its outcome shared —, `AnsweredAfterSettlement` — the other
system answered after an operator had [settled the call](Several-instances#calls-that-leave-the-system-505)
(#1843)), the lease's
`scopeKey` and `token`, and `holderInstanceId`. Never the request or the result. Its
`OutboundCall` row of the audit log is written first; an observer that throws is a warning.

<!-- snippet-context
import {
  Observer,
  OutboundCallEventOutcome,
  type OutboundCallEvent,
} from "@agboss/core";
-->

```ts
@Observer()
export class UnreconciledCallAlert {
  onOutboundCall(event: OutboundCallEvent) {
    if (event.outcome === OutboundCallEventOutcome.Unknown)
      console.warn(`${event.target} ${event.operation}: left pending at attempt ${event.attempt}`);
  }
}
```

## Pause answers

Who answered each pause, and how, is not an event of its own — it is in the execution record
(#267 S107): `result.record.pauses` (`{ includeRecord: true }` on `execute` / `resume`) lists every
resolved pause of the tree in the order asked — `PauseAnswerRecord` (`pauseId` — none for a
`PauseRespondent.Delegate` pause —, `step`, `role`, `answerer`, `actor` (the person), `resolution:
PauseResolution`, `askedAt`, `resolvedAt` (`Date`s; ISO texts in the history record and the stores), `decision`),
the decision masked like the rest of the record ([Pauses → who answered](Pauses#who-answered-resultrecordpauses)).
`onExecutionResume` still names each decision a pass takes and its `actor`. A reply
interpreter's model call (#267 PR 3) is traced under the pause's execution (its tenant and root
execution in the trace's metadata) and its cost is in `spend` under `channel-interpreter:<name>` —
not an agent model call (no `onModelStart` / `onModelEnd`). It runs in the pause's execution frame
(its tenant for the rate limits) and its model reads through the application's and the workflow's
PII policies. The record's `pauses` come from the execution records
(`ExecutionRecordRepository.findPauseAnswersByTenantIdAndRootExecutionId`): the pause records'
retention never changes them.

## Tool calls and steps

What an execution did step by step is in its result and record too (#395), not only in the events:

- `result.toolCalls` — every tool call of the root execution's agents, in call order, real values
  (like `output`); each child's own in `result.children[i].toolCalls`. One `ToolCallRecord` per
  call: `step` (its `component` is the tool with its join keys — `promptHash` of its description,
  `schemaHash` of its input and output, as `describe --json` gives them —; `nodeId` / `visitNumber`
  the agent's visit; `callId`, `toolLoopIteration`, `validationAttempts`), `input`, `output`,
  `status: ToolCallStatus` (`Succeeded`, `Failed`, `InvalidArguments`, `Declined`, `TimedOut`, and
  for a tool interceptor's decision, #384: `Replied` — `output` is its message — and `Blocked`),
  `error?`, `isResultTruncated`, `startedAt`, `endedAt`. A call to a tool the agent does not have is
  `UnknownTool` (#395 S6): nothing ran, `step.component` names what the model called, `error` what
  it read.
- `result.record.toolCalls` (`{ includeRecord: true }`) — the same, masked like the rest of the record.
- `result.record.steps` — one `ExecutionStepRecord` per visit of a node, in the order the visits
  ended: `step`, `inputHash` (a stable hash of the values it read — the same input, the same hash on
  every machine and run; a start's is its input's), `decision?` (#401: what it decided — `route:<node>`
  for a router, `launch:<node>,…` for the routes it launched, `variant:<class>` for a `oneOf` answer,
  else `answer:<hash>` of its value — never the value itself, so it holds no PII; none when it gave
  nothing — what the [Mesh Hub](Mesh-Hub)'s radar counts), `judgeVerdicts` (`JudgeVerdictRecord`: `judge`,
  `attempt`, `passed`, `reason?`, `metrics?`), `guardrailDecisions` (`GuardrailDecisionRecord`:
  `guardrail`, `side`, `isBlocked`, `probability`), `spend`, `startedAt`, `endedAt` and `error?` —
  the failure a side path took. Each child's own are in `result.children[i].steps` (#395 S6).
- **A failed visit keeps its records** (#395 S6): an agent whose step fails — a
  `StepError.QualityGate`, a call a tool interceptor blocked, a guardrail's block, a limit, any error —
  keeps the tool calls it made, its judges' verdicts and its guardrails' decisions (the blocking one
  last). A side path that takes the failure records them in `toolCalls` and in the visit's `steps`
  entry (with its `error`); a failed parallel branch does the same; a failure no side path takes
  ends a child with them in its `ChildExecutionRecord` (`toolCalls`, `steps`). A root execution that
  fails returns no result; its kept history has them ([Execution-history](Execution-history)).
- **And its spend** (#899): every call the step made before it failed — the model's, its tools', its files'
  transcriptions and redactions — is in `spend` of its `steps` entry, of the child's record, of the result
  and of the turn's record, once, whatever failed: a file of a tool's result, a project's own transcriber,
  an output guardrail. Budgets never depended on it: they read the cost ledger, written at each call.
  It is kept by step and execution, not on the error object: an error your code keeps and throws again (a
  constant, a cached rejected promise) carries nothing from one execution to another. Such an object's own
  `usage` shows the spend of the first execution that threw it, and once a second one throws it only what it
  was made with; make a new error for each failure if you read `error.usage`.
- A model call whose tool-call arguments are no JSON (truncated; the provider's
  `invalid_tool_calls`) is an `InvalidArguments` call, counted in `validationAttempts` — the model
  reads why and tries again; a truncated answer is an invalid answer.

## Operator directives (#1529)

`onExecutionSteered(event: ExecutionSteeredEvent)` is told once per outcome of an operator's directive
([Pauses](Pauses#steering-an-execution-appsteer-1529)): `steerId`, `outcome` (`SteerOutcome.Recorded`, `Superseded`,
`Consumed`, `MissedTargetAgent`), `targetAgent?`, and for a consumption `consumedBy` / `consumedByExecutionId` (a child's
id when a child's agent read it) — on the root execution's identity (a consumption: the step's). It never carries the
instruction or who steered: the actor is only in the status history and the execution history's `steers[]`, under the
actor write guard. The framework's log says `steer.recorded`, `steer.superseded`, `steer.consumed` (information) and
`steer.missed-target-agent` (a warning), with the execution's ids only; the active OpenTelemetry span, when there is one,
gets the event `agboss.steer.<outcome>` (`agboss.steer.id`, `agboss.steer.outcome`, `agboss.steer.target_agent`,
`agboss.steer.consumed_by`) and, for a miss, the attribute `agboss.steer.outcome = "missed-target-agent"`. The lease-scoped
audit log (`ExecutionAuditLogRepository`) is untouched: a paused tree has no lease token. A history store that fails is a
warning (`steer.history-unwritten`), never the step's or the call's failure.

## PII in events, logs, traces and the record

Every event an observer gets, every line of the framework's log, every span a trace exports and
`result.record` are masked by the PII policies of the application and of the workflow (#120 AC7) —
always the whole list: an agent's or a router's `excludePiiPolicies` changes only what its own
model reads. It is the workflow **of that run** (#1130): a run of a workflow that lists a policy is
masked by it whatever the application's other workflows list; a run is never masked by another
workflow's list. A child's run is masked by its **chain** (#1150): the application's, the root's,
every ancestor's and its own lists — its spans (each step's `workflowChain` metadata names the
chain; a chain naming a workflow the application does not trace, or one that is unreadable, is
masked by every workflow's mask), its log, every event of it (its own start, end and error
included), its record in the root's `result.record.children` and kept history, its pause answers
in the root's `record.pauses`, its pending pauses in the root's `onExecutionPause`, its outbound
calls and its pause notices — on its parent's instance or any other. The root's own fields are
masked by the root's chain only: a policy only a child lists masks the child's part, never the
root's ([Guards → Levels](Guards#levels)). What belongs to no one run — the
application's own log (an observer's failure, a startup line) and its audit log — is masked by the
union of the application's and every workflow's policies, as is a span that names none of its
application's workflows: fail closed, never weaker than any run's own mask
([Tracing → PII never reaches the provider](Tracing#pii-never-reaches-the-provider)). The masking uses the formats and a project's own detectors, never a model (nothing
outside a step calls one); a `block` kind is shown as `<kind>` and fails nothing. An
event keeps its shape, and every text in it is masked wherever the value holds it: a model call's `messages` (plain
`ShownModelMessage`s, #1313f), the keys of an object (two that become the same are `<email>` and `<email>#2`), the
fields of a class instance (it stays of its class; one with a `toJSON` is shown as what that writes), the entries of a `Map` and
a `Set`, an `Error` (a copy of its class: message, stack, cause and fields). What the mask cannot read is a placeholder: bytes
are `[binary N bytes]`, a symbol `<symbol>`, a function `[function]`, a file's bytes in a message `[file bytes]`, a value that throws when it is read `<masked: the PII mask failed>`. The names of the
framework's own fields and of a DTO's are code: no detector is asked about them, so an event keeps them when a project's detector
is stuck; any other key is then the placeholder too. Numbers, booleans and dates are shown as they are. Each object is read
once: one inside itself is `[Circular]`, one more than 64 levels deep `[too deep]`, and past 100,000 objects of one value the
rest is `<masked: the PII mask failed>`. **The copy of an instance or an error has no private state**: a getter or a method of its class
that reads a `#field` throws. `status`, `statusCode`, `statusText`, `statusMessage`, `ok`, `code`, `type`, `url`, `method` and `redirected` given
by a getter are kept as plain fields, so `error.response.status` can be read. An event that cannot be masked at all is not
given to the observers; the log is told (`observer.failed`), and the execution goes on with its own result or error.
**A line of the framework's own log waits for a project's detector**, as a component's `Logger` does: it is written in the order of the
lines, within the detector's `timeout`; past it, or when the detector throws, its message is `<masked: the PII mask failed>`, and its `code`,
execution and tenant stay. A detector that ran out of time is not asked again for a while — one timeout, then twice as long each time,
up to a minute — and the lines of that while are the placeholder at once, so a stuck detector holds the log up once, not once a line. A trace of the graph's state also hides
the execution's own PII channels: the token map's values (`piiTokens`), the sensitive values
(`piiValues`) and the context fields marked `sensitive`. The tool itself, the scope and the
checkpoint keep the real values ([Guards → PII policies](Guards#pii-policies)).

There is no PII policy hook: `onPiiPolicyStart` / `onPiiPolicyEnd` (the old approval-time masking)
are removed in #120 — an observer that still implements one fails assembly with
`[observer.unknown-hook]`.

## Metrics

The numbers behind autoscaling — queued children, step slots, held leases, and counters of
takeovers, hand-overs, ended executions and undo actions — are published through an OpenTelemetry
meter the app is given, by a built-in observer called before yours: [Metrics](Metrics) (#485).

## The execution stream (#1613)

An application can record each execution tree's timeline — the streamed text, tool calls, steps, pauses, lease takeovers,
the end — in its `ExecutionStreamRepository`, so that **any** instance (and any tool) reads it from any cursor:
[`app.watchExecution`](App#appwatchexecutionrootexecutionid--tenantid-ownerid-aftersequence-view-follow-signal--1613), the
server-sent events helpers, `agboss executions watch`, the live inspector.

**It is opt-in.** Recording starts only when the application sets `@Application({ retention: { executionStream } })` — a
duration for how long an ended tree's stream stays readable, or `StreamRetention.WhenTreeEnds` — or lists an
`ExecutionStreamRepository` of its own in `providers` (then 30 minutes unless `executionStream` says). Otherwise nothing is
recorded and the model calls are made exactly as before. **Recording the text means the model is asked to stream**: an
application that records streams every agent call, whether a caller listens or not. `retention.maxStreamEventsPerTree`
(100 to 100,000, default 10,000) is the ring buffer of a tree; the oldest events go first and a reader whose cursor they
passed is told (`cursor-expired`).

**What is stored is masked before it is stored (#1150).** The text is masked by the policies of the workflow chain that
makes it (the application's, the root's, the ancestors' and the child's), never revealed: the tokens of a model that said
`ann@example.com` in pieces of two characters are held in a window of 128 characters — a private key's block from its BEGIN
line on — until no value of a known format lies across the cut. With a project's own detector (`PiiPolicyHandler`) the
attempt's text is written at its end, masked once; when every such detector declares `maxMatchLength`, a sentence at a time as it
is said, which is as safe as the bound is right ([PII policies](Core-PII-Policies)). A detector that fails or is late leaves
`<masked: the PII mask failed>` for what waited and for the rest of the attempt, never the text. An agent whose answer waits for a blocking check (an output guardrail, a blocking policy) writes
nothing until the checks passed, and then the answer once; a retracted attempt leaves a `discarded` event if any of its text
was written. No actor is ever in a stream row, so an actor's anonymisation never rewrites one. The other events are what an
observer hears (already masked) — a step's end carries its duration and, when its own usage records say it (an agent, a model router), its spend `costUsd`: absent when it is not known, never `0`, and only in the operator view.

**Erasure reaches it.** `execution_stream_heads` and `execution_stream_events` are in the data map (deleted by tenant,
owner, thread and root), every write and every read looks at the tree's `erased_at` inside its own transaction, so a late
writer of an erased tree is refused (`ExecutionError.Erased`) and nothing of it is readable; a reader that is waiting is
woken and told. See [Erasure](Erasure#the-execution-stream-1613).

The inspector (`agboss dev --inspect`, `agboss hub ui --live`) is a server on 127.0.0.1 only behind a random token, read-only
and with no CORS header. It follows an execution you name, or one picked from the kept executions of a tenant (`/api/executions`, read like `agboss executions list`: it needs `retention.executionRecords`).

## Reflection: what the runs add up to (#1664)

An application counts its own runs, at no model cost, and keeps the counters after `historyTtl` took the runs' records: per hour,
workflow, build and profile the runs that succeeded, failed or were cancelled, feedback, judge verdicts, tokens, cached tokens, spend,
a duration histogram and the error codes, and per node its visits, errors, judge retries, tool spins, `maxVisits` hits and guardrail
blocks, the pauses it opened, the ones nobody answered (their deadline passed, or the run ended while they waited) and the tool approvals a
person declined or edited. A node's pauses are counted once the run has ended; a child workflow's count at the node that launched it, and the
time they waited is not in the run's duration. The bucket's own pause counters move while the runs wait: `pausesOpened` in the hour a pause
was asked, `pausesClosed` in the hour it closed, so over a window that holds both their difference is what waits now. `stalledPauseRuns`
counts a run once when a pause of it waited longer than its reminder or, without a reminder, than `stalledPauseAfter`, in the hour that pause
was asked; `pauseCohortRuns` counts the runs it is a part of: those that asked a pause in the hour, each once, and those that ended in it
and never asked one. A `stalledPauseAfter` that is not shorter than `rollupTtl` counts nothing: the hour is gone by then. Beside them it keeps a few **samples** of the runs that went wrong (a tool spin, a saturated cycle, an incident, a pause nobody
answered, a declined or edited tool approval, a negative feedback, a judge a person disagreed with): the names on the run's path, its status and its codes — no input, no answer, no free text.

It is on by default. `@Application({ reflection })` changes or stops it:

```ts
import { Reflection } from "@agboss/core";
import { days, hours, minutes } from "@agboss/core/units";

// @Application({ …, reflection })
export const reflection = Reflection.periodic({
  rollupTtl: days(90), // default days(30)
  bucketWindow: "1d", // default "1h"
  anomalyReservoirPerBucket: 50, // 0 to 200 per tenant, workflow, kind and slice; default 25; 0 keeps no sample
  anomalyTtl: days(14), // the default
  repeatAfter: minutes(10), // the default; from ms(0) to hours(24)
  stalledPauseAfter: hours(24), // the default; a pause with a reminder stalls at its reminder
});
```

A slice is an experiment's variant, its control, the shadow runs, or the runs outside every experiment: each has a ring of its own, so a
canary's samples never push out those of the ordinary traffic.

`Reflection.disabled()`, or `rollupTtl: Ttl.None`, records nothing. A TTL that is not finite is refused at the assembly
(`reflection.unbounded-ttl`), as are a reservoir outside 0 to 200 (`reflection.invalid-reservoir`), another window
(`reflection.invalid-window`), a `stalledPauseAfter`, `repeatAfter` or `scoreLease` that is no such duration (`reflection.invalid-duration`)
and a live judge that is none (`reflection.invalid-judge`). The retention sweep removes what is past its TTL, also after recording was stopped. A dry run
(`app.simulate`) is never counted, and a failed write is a warning in the log (`reflection.failed`), never the run's failure.

The rollups are written in the background: no run waits for them. `app.close` writes what waits within the shutdown timeout; past it, and past 1000
waiting rollups, the oldest are dropped and the log says how many (`reflection.dropped`). An application that keeps its history
(`retention.executionRecords`) records its own runs of the last 47 hours again when it starts (not those another application kept in the same store), so a crash loses none of
them, and each still counts once. A run that ended less than `repeatAfter` before is left until then: the instance it ended on knows more of it (its build, what its last
visit spent) and writes first; what that one writes later adds nothing. Without a history a crash loses the rollups that waited; a feedback is never repeated, but for one
the store refused while it looked whether the old tree of its run can be collected: it is written with the next rollup, or dropped with a warning (`reflection.failed`) when it is refused again.

**Reading it.** `app.reflection`, or `deps: [ReflectionService]` in an `@Action` of a reflection workflow of your own:

- `summarize({ tenantId, sinceMs?, untilMs?, workflow?, buildId? })` — the totals, `p50` and `p95`, and each workflow with its nodes;
- `detectHotspots(request, thresholds?)` — `{ hotspots, workflows }`: the places worth a look, the most severe first, by fixed rules over the
  counters, each with what to discuss and the runs that show it; `workflows` marks one with fewer than 20 runs as `insufficient-data`, which is
  not health; `judgeFirstBlocked` says a judge of that workflow is disagreed with, so calibrate it first;
- `listAnomalies({ tenantId, bucketKind?, limit })` and `getSample({ tenantId, executionId })` — the samples. A sample lives for `anomalyTtl`; its masked preview (`showText: true`) is stored only when it cannot outlive the run's execution history (`endedAt + effectiveHistoryTtl >= recordedAt + anomalyTtl`), else it is omitted.

A read's `scope` says whose runs it counts:

| `scope` | the runs it counts |
| --- | --- |
| `"primary"` (the default) | the ordinary traffic of your users: the runs outside every experiment and those of an experiment's **control** (`variantId: "control"`), which got no variant |
| `"include-canaries"` | the runs of the experiments' variants too; the default of a `summarize` or `detectHotspots` that names an `experimentId` or a `variantId` |
| `"shadow-only"` | the shadow dry runs alone, which neither of the others counts |

The counters are kept by the hour (or by the day, with `bucketWindow: "1d"`) and an hour cannot be split: a window counts the hour its `sinceMs` falls into
whole, and the `window.sinceMs` of the summary says from when it counted.

From a terminal: [`agboss reflect`](CLI) reads the same, with `--remote <url>` from the
[control plane](Context-And-Authorization) of a running instance, with no project and no database credentials. `agboss generate workflow ops-reflect-workflow --template reflection` writes a workflow whose
action reads the hotspots of its run's tenant with no model call; start it from your scheduler and send its text where you want it.

Every read is of one tenant and names it (`validation.tenant-required`); only `summarize({ allTenants: true })` adds up every tenant's runs, for an
operator's view, never for what a tenant is shown. The rows are in the store of
[`ReflectionRollupRepository`](App); [`app.eraseData`](Erasure) deletes a tenant's counters and samples, and an owner's or a thread's samples. A write for keys an
unfinished erasure blocks is refused, so no sample of an erased person is written behind it.

### Judges on kept runs

<!--
```ts file=support.workflow.ts
import { Agent, inline, onStart, Ttl, Workflow, WorkflowFinish, WorkflowStart } from "@agboss/core";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "@agboss/core/dto";
import { days } from "@agboss/core/units";
@WorkflowStart({ name: "kept-support-workflow-start", description: "A message", input: WorkflowStartTextDto })
export class KeptStart {}
@Agent({ name: "kept-support-agent", description: "Answers", prompt: inline("Answer the message."), model: "moonshotai/kimi-k2.6" })
export class KeptAgent {}
@WorkflowFinish({ name: "kept-support-workflow-finish", description: "The answer", output: WorkflowFinishTextDto })
export class KeptFinish {}
@Workflow({
  name: "kept-support-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(KeptStart)
      .toAgent(KeptAgent)
      .toFinish(KeptFinish),
  ],
})
export class SupportWorkflow {}
```
-->

`app.reflection.scoreSample` has the judges you name score a share of a workflow's kept, finished runs and adds their verdicts to
`judgePassedRuns` and `judgeFailedRuns` of the hour each run ended in. It is the one method of the service that calls models. Name the judges beside the application, the same
`@Judge` classes your eval suites list; no file is searched for them:

```ts
import { inline, Judge, judgeCertificateIn, Reflection } from "@agboss/core";
import { PlainTextDto } from "@agboss/core/dto";
import { days, minutes } from "@agboss/core/units";
import { SupportWorkflow } from "./support.workflow.js";

@Judge({ name: "tone-judge", model: "openai/gpt-6-luna", output: PlainTextDto, prompt: inline("The answer is polite.") })
export class ToneJudge {}

// written by `agboss eval certify --out src/judges`; it never throws, so an application with a damaged file can be certified again
const certificate = judgeCertificateIn(new URL("./judges/tone-judge.support-workflow.json", import.meta.url));

// @Application({ …, reflection }); your build copies the JSON beside the code
export const reflection = Reflection.periodic({
  judges: [{ workflow: SupportWorkflow, judge: ToneJudge, certificate }],
  scoreLease: minutes(10), // the default; up to hours(24)
  maxCertificateAge: days(90), // unset: a certificate never expires
});
```

`scoreSample({ tenantId, workflow, judges?, sampleRate?, maxSpendUsd?, maxTokens?, sinceMs?, idempotencyKey?, signal? })`:

- **It has a limit or is refused.** Without `maxSpendUsd` or `maxTokens` it throws `ConfigError.Option`. The call that reaches the limit is the last
  one (`stoppedBy`). Under `maxSpendUsd` alone it stops after the first call of a model that has no price (`"unpriced"`).
- **A call that fails without saying its cost** (a timeout, a broken connection) may have been billed: it counts against the limits as the dearest call before it,
  and three in a row, of one judge or of all, stop the scoring (`"unknown-cost"`) whatever its limits are: another judge that answers, a judge of code or a text the PII policies refused does not hide a judge that is down. A later `scoreSample` asks for those runs again.
- **It is production spend, and stops no run.** Every paid call is in `agboss.instance.models.spend` and `…models.tokens` of the instance that made it, under the
  scored `workflow` and the judge's model, also a call whose holder died before its verdict was kept ([Metrics](Metrics)). It counts against the limits of this
  call only, never against a [budget](FinOps) of the application, a tenant or an execution, so a judge cannot use up what a customer's run needs. The cost report of
  the scored run stays as it was.
- **What it cost stands beside the runs it is about**: `summarize` and `agboss reflect summary` tell it per tenant and workflow as `judgeCalls`, `judgeSpendMicros` and
  `judgeTokens`, apart from `totalSpendMicros`, which is what the runs spent themselves. A cost nobody can know, of a call that failed without saying it or of an instance that
  died, is `estimatedJudgeCalls`, `estimatedJudgeSpendMicros` and `estimatedJudgeTokens`: a guess by what the known calls cost, no invoice. Two limits: it is dated by the **end
  of the scored run**, not by the call, and it lives as long as `rollupTtl`. Only the metrics have the calls whose end was never written: of a run erased meanwhile, of a run
  whose rollup had expired, and of an instance that died when nobody took its run over.
- **Only a certified judge scores.** A certificate is `{ judgeId, model, promptCriteriaHash, agreementScore, calibratedAt }`. Before anything is spent it is compared
  with the judge as this instance runs it: another model, provider, snapshot, criterion, threshold or generation parameter, an agreement (Cohen's κ) below 0.7, or no
  certificate at all is a `ReflectionJudgeRefusedError` (`reflection.judge-refused`, its `refusal` says which). Production never calibrates. A judge
  decided by code alone costs nothing and needs none; a judge whose class asks the model itself cannot be certified: declare it as `@Judge({ model, prompt })`.
- **CI writes the certificate**: `agboss eval certify --suite <name> --out <dir>` runs the strict [Judge Gate](Judges-And-Quality-Gates) on the judge's fixtures (the signed ones, in a project that signs), with the
  suite's workflow and the model provider the judge has in production (a provider the suite names for its own runs is not used), and writes `<judge>.<workflow>.json` for each
  reliable judge. It calls the models each time. A judge that fails gets no file, and its older one is removed.
  A judge of several workflows is certified for each, by a suite of its start: one `--out` directory holds them all. Its one fixtures file has the strict gate's ten of a kind for each workflow,
  told apart by the fixture's `finish`. The judge's name is part of the file's name, so it must be kebab-case (`eval.judge-name-no-file`).
- **A drift shows before production scores**: `agboss build` ends (`build.judge-certificate`, exit 3) and `createApp` refuses to start when a certificate is not the judge's as it runs now. A
  file that is missing, unreadable or damaged is such a drift too (`invalid-certificate`, with the file). A judge declared without a `certificate` is only a warning of the build: leave it out until
  the first one is written. Tests and the CLI's own commands start such an application, so that it can be certified again.
- **An age limit is yours to set.** A provider may move a model alias to other weights without a change in your code, and no hash sees that; `maxCertificateAge` asks for a new
  certificate after that time. Time alone never stops a start: a certificate that is too old stops `scoreSample` and `agboss build`, and an application that ran yesterday restarts today.
- **It protects against drift, not against forgery.** A certificate is a plain file without a signature: whoever may change your repository or your build can write one by hand, and
  the judge then scores and spends within the limits of each request. Review a change of the file like a change of code, and let CI write it.
- **A run is scored once per judge**, whoever asks and however often: it is claimed before the model is called. When an instance dies while it scores, another
  takes the run over after `scoreLease` (a judge may take longer: an instance at work renews it); what the lost call cost nobody knows, so the new one counts twice against the limits; when the new one asks nobody (the run is gone), the lost one counts as the dearest call so far. A changed judge scores the runs anew.
- **A request can be repeated.** Under an `idempotencyKey` (24 hours, per tenant) the same request again gets the first one's report and spends nothing; after a crash,
  `signal` or `"unknown-cost"` it goes on with what is left of its limits. While the first still runs, and for a key given with another request, it is a `ReflectionScoreKeyError`
  (`reflection.score-key-in-use`, `isRunning` says which). Only a digest of the key is kept.
- **The sample is stable**: `sampleRate` (default 0.1) picks runs by their ids, so the same runs are in it every time. The window is the last 7 days unless `sinceMs` says otherwise.
- **It needs the history** (`retention.executionRecords`, a `historyTtl` other than `Ttl.None`), else `HistoryError.NotConfigured`. Runs whose payload was compacted are left out.
- The judge's model reads through the workflow's PII policies. A text they block, or a detector that fails, gives no verdict (`noVerdict`), and nothing is sent; what a detector
  that asks a model cost counts, and such a run is not asked again.
- `agboss reflect score --workflow <name> --max-spend <usd>` and `POST /control/v1/reflections/score-sample` do the same from outside. A client of the route that leaves, or whose own timeout ends, stops the scoring: the call under way is still settled.
- An erased run is not scored, and a verdict that comes back after the erasure is dropped (`discarded`).

## Registering an observer

1. A class decorated with `@Injectable()` (its `deps` injected like any component).
2. It implements the hooks it needs.
3. It is listed in `@Application({ observers })` — the only place; `@Workflow` takes none.

The container creates observers at app start. Assembly rejects an observer with no hook
(`[observer.no-hooks]`) or a misspelled one (`[observer.unknown-hook]`, `did you mean onToolEnd?`).
An observer that throws is a warning in the application's log (`observer.failed`) and never fails
the execution. An observer is `at-least-once` by definition: each hook runs outside the step that raised the event, so a write
it makes (a metric, an audit mirror) is not held to that step's effect statements ([ADR-0041](ADR-0041-A-write-is-checked-twice))
and does not count in its `sendOnce` external write (#1459).

## Example: a tracer

<!-- snippet-context
import { inline, Agent, Budget, BudgetPeriod, BudgetScope, WorkflowFinish, WorkflowStart, Workflow, onStart, type BudgetHandler, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "@agboss/core/dto";
import { usd, type Usd } from "@agboss/core/units";
@WorkflowStart({ name: "support-workflow-start", description: "A message", input: WorkflowStartTextDto })
export class ChatWorkflowStart {}
@Agent({ name: "support-agent", description: "Answers", prompt: inline("Answer the message."), model: "moonshotai/kimi-k2.6" })
export class SupportAgent {}
@WorkflowFinish({ name: "support-workflow-finish", description: "The answer", output: WorkflowFinishTextDto })
export class ChatWorkflowFinish {}
@Workflow({
  name: "support-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(ChatWorkflowStart).toAgent(SupportAgent).toFinish(ChatWorkflowFinish)],
})
export class SupportWorkflow {}
@Budget({ name: "support-application-budget", scope: BudgetScope.Application, period: BudgetPeriod.Day })
export class SupportApplicationBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(10);
  }
}
@Budget({ name: "support-tenant-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day })
export class SupportTenantBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1);
  }
}
@Budget({ name: "support-execution-budget", scope: BudgetScope.Execution })
export class SupportExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(0.1);
  }
}
-->

```ts
import {
  Application,
  Observer,
  type AgentEndEvent,
  type AgentStartEvent,
  type ExecutionErrorEvent,
  type ModelEndEvent,
} from "@agboss/core";

@Observer()
export class ConsoleTracer {
  onAgentStart(event: AgentStartEvent): void {
    console.log(`[trace] ${event.step.nodeId} started in ${event.executionId} (${event.tenantId})`);
  }

  onAgentEnd(event: AgentEndEvent): void {
    console.log(`[trace] ${event.step.nodeId} finished in ${event.executionId}`);
  }

  onModelEnd(event: ModelEndEvent): void {
    console.log(`[trace] ${event.caller} → ${event.model}: ${String(event.usage.inputTokens + event.usage.outputTokens)} tokens`);
  }

  onExecutionError(event: ExecutionErrorEvent): void {
    console.error(`[trace] ${event.workflow.name} ${event.executionId} failed`, event.error);
  }
}

@Application({
  name: "support-application",
  version: "1.0.0",
  workflows: [SupportWorkflow],
  budgets: [SupportApplicationBudget, SupportTenantBudget, SupportExecutionBudget],
  observers: [ConsoleTracer],
})
export class SupportApplication {}
```

## The framework's log

The framework writes its own log through the application's `Logger` (#261) — infrastructure like the
`Clock`: the built-in `ConsoleLogger` writes one line per entry on standard error; your own
`extends Logger` (`write(entry: LogEntry)`, `LogEntry`: `level`, `code`, `message`, `time`, and the
place the entry was written in — see [Structured logs](#structured-logs-1610)) goes in
`@Application({ providers })`. It replaces the process warnings
of earlier versions. A logger that throws is ignored.

**At start, once**, only what the decorators say — no project code is called (no `maxSpend()`, so
no budget amount), nothing per tenant — two kinds of lines, then the startup warnings:

```text
15:02:11 INFO  Started job-scout-application 1.0.0 — profiles base+prod, host scout-7f3a, process 41237
15:02:11 INFO  Worst case of one chat-workflow-start call: 1 workflow execution, 1 at the same time, 12 steps
15:02:11 WARN  [application.in-memory-pauses] in-memory pauses: the pause records (PausedExecutionRepository) and the checkpoints (BaseCheckpointSaver) are kept in memory — another application instance cannot resume a pause and it is lost on restart — name a durable @DatabaseStorage in @Application({ storage }) [app.warning]
```

More at start is the project's own: a component with `OnStart` logs what it wants (a budget is a
component and can be injected).

`LogLevel.Debug` is the fourth level, for a developer's own sink: the framework itself writes none.

**While it runs**, only problems of the system: `LogLevel.Warn` at risk (`execution.recovered`,
`recovery.incompatible`, `observer.failed`, `pause.notice-failed`, `pause.notice-recipient-unknown`,
`pause.expiry-handler-failed`, `pause.expiry-failed`, `pause.reminder-failed`, `pause.reassign-send-failed`,
`pause.resend-failed`, `pause.channel-not-found`, `pause.answer-log-failed`, `mcp.arguments-unchecked`) and
`LogLevel.Error` broken (`recovery.failed`, `app.close-failed`, `pause.notice-dead`,
`pause-timers.failed`), each with its `executionId` / `tenantId` for search. The pause notices
(#940, [Pauses → Telling the channel and the listeners](Pauses#telling-the-channel-and-the-listeners-940))
log a failed attempt (`pause.notice-failed`: the receiver, the pause's `pauseKey`, a fixed problem
code), a mailbox set aside after `retention.pauseRecords` (`pause.notice-dead`) and a receiver no
instance knows (`pause.notice-recipient-unknown`); a look of the pause timers that failed is
`pause-timers.failed` (the other looks and the next tick go on). A pause's deadline (#941, #942) adds three
warnings, each with the tenant and the root execution and never an error's message: an expiry handler that
threw, timed out or answered wrongly (`pause.expiry-handler-failed`, the expiry then fails the step), the
expiry machinery itself failing for a pause (`pause.expiry-failed`) and a reminder that failed
(`pause.reminder-failed`) — the look goes on with the other pauses. A reassignment (#946) adds two more, each with the
tenant and the root execution and never the new pause's id: the new send that failed right after the write
(`pause.reassign-send-failed`) and the re-send look's failed attempt (`pause.resend-failed`); the look asks again. An
act on a pause whose target or channel this build does not have, or an answer that a listener under a channel's new name got for
a pause of the old one, is refused and told as `pause.channel-not-found` (#1520). An answer that was recorded, but whose entry in the answer log
could not be written, counts and is told as `pause.answer-log-failed` (#1614): the retention writes the entry before it removes the pause. One execution's details
are its trace; a tenant's spend is the cost ledger; a rejected execution is `onExecutionRejected`.

**Assembly warnings** (in `app.warnings` and the start log; errors under `language: { warnings: error }`;
silent in tests — `testWith` logs no start and no warning, and an unlisted `Logger` is silent
there):

| Code                                | When                                                                                                                                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `application.in-memory-cost-ledger` | tenant or application budgets on the built-in in-memory ledger: each instance counts on its own, the counters reset on restart                                                  |
| `application.in-memory-pauses`      | a workflow can pause (a tool with a channel) on the built-in in-memory paused executions or checkpoints — the message names the one left in memory (#644)                       |
| `application.in-memory-child-queue` | a child is launched with `placement: ChildPlacement.AnyWorker` on the built-in in-memory child queue: it runs only on the instances of the process that launched it (#333 PR 2) |

## Structured logs (#1610)

Cloud log aggregators (CloudWatch, Cloud Logging, Datadog, Loki) and OpenTelemetry collectors want a
record, not a line: one JSON object per entry, with the instance, the build, the execution tree, the
step, the lease and the trace it belongs to. Three parts, none of them stores a row (a log sink is
"out of reach" in an [erasure report](Erasure)).

**`LogEntry` carries its place.** Besides `level`, `code`, `message` and `time` (always the
application's `Clock`, never the wall clock) an entry has, where they are known: `instanceId`,
`buildId` (an attested build's manifest hash only), `tenantId`, `rootExecutionId`,
`parentExecutionId`, `executionId`, `threadId`, `workflow`, `nodeId`, `visitNumber`, `callId`,
`itemIndex`, `copyNumber`, `leaseToken` (while the step holds its lease), `traceId` / `spanId` /
`traceFlags` (W3C: 32 and 16 hex, only when non-zero: the span your code opened in the step, else the
step's own; none where nothing traces) and `attributes`, a JSON-safe record. Every
entry of the framework and of a component is stamped with the step it is written in — the framework's
own entries with the instance and build too. `ConsoleLogger` keeps its human line and adds
`traceId=…` and `key=json` pairs only when the entry has them.

**`JsonLogger`** is a `Logger` for `@Application({ providers })`: one line of JSON on standard error
per entry — `timestamp` (ISO), `severity` (`DEBUG`, `INFO`, `WARNING`, `ERROR`), `severityNumber`
(`5`, `9`, `13`, `17`), `level`, `code`, `message`, then the fields the entry has. One image reads in
every aggregator; `JsonLogger.configure({ dialect: "gcp", gcpProjectId: "acme-prod" })` adds Cloud
Logging's `logging.googleapis.com/trace`, `…/spanId` and `…/trace_sampled`; `stream` replaces
standard error.

```ts
import { Application, JsonLogger } from "@agboss/core";

@Application({
  name: "orders-application",
  version: "1.0.0",
  workflows: [],
  providers: [JsonLogger.configure({ dialect: "gcp", gcpProjectId: "acme-prod" })],
})
export class OrdersApplication {}
```

**`StepLogger`** is what a component logs with — a core service, injected with no provider listed
and pure to the [effect check](Tools), so a `@Tool`, an `@Action`, a `@Router`, a `@Judge`, a
`@Guardrail`, an `@Observer`, a `@Channel` or an `@Injectable({ effect: "pure" })` takes it in `deps`:

```ts
import { Injectable, StepLogger } from "@agboss/core";

@Injectable({ deps: [StepLogger], effect: "pure" })
export class OrderNotes {
  constructor(private readonly log: StepLogger) {}

  checked(orderId: string, contact: string): void {
    this.log.info("order.checked", `order ${orderId} checked for ${contact}`, { orderId, contact });
  }
}
```

`debug`, `info`, `warn` and `error` take a stable `code`, a message and optional `attributes`. The
place of the step, its lease and the trace are read at the call, before anything waits. The message
and every string of `attributes` (nested objects, arrays, an `Error`'s message) go through the
`@PiiPolicy` policies of the workflow chain — the root's, every ancestor's and the current one's, as
every other [observability](#pii-in-events-logs-traces-and-the-record) boundary; outside a step, the
union of every policy of the application and its workflows — before the `Logger` or the OpenTelemetry
exporter sees them: a policy's own asynchronous `findMatches`, the execution's `sensitive` context
values and the bytes of a file (shown as its size and `sha256`) included, never a model. Values are
made JSON-safe first (`Error` → `{ name, message, code? }`, `Date` → ISO text, `bigint` → text, a cycle
→ `[Circular]`). Entries are written in the order of the calls, whichever policy is slow; a policy
or a `Logger` that throws never fails the step — the text becomes `<masked: the PII mask failed>`, and
a `Logger` that throws is told to the process once (`AGBOSS_LOGGER_FAILED`). The `Logger` a component
injects directly (`deps: [Logger]`) goes through the same pipeline.

Before the policies, an entry written in a step hides the `sensitive` fields of the workflow chain and of the children they
launch (#1763): an attribute named like one shows its placeholder at any depth (`{ cardNumber }` → `<card-number>`), and a
value the step was given in such a field — its input, a tool call's arguments, its contexts — is hidden wherever the message or
an attribute quotes it. A value the step's own code made, or the same value in another spelling, is found by the policies only.

A project's own detector (`@PiiPolicy({ action, timeout, maxMatchLength })`, `seconds(5)` by default, `[pii.timeout-invalid]`
for anything but a positive duration up to a day) bounds one entry's masking: past it the entry is written
as `<masked: the PII mask failed>`, never raw, and the queue goes on. `app.close({ timeout })` is never
held by it: when the stop's end passes, the entries still waiting are written the same way.

`await app.flushLogs()` waits until every entry logged so far is written and the provider flushed;
`execute`, `resume`, `cancel`, `stop`, `unpause` and `close` do it before they return.

**OpenTelemetry logs.** `createApp(App, { loggerProvider })` takes an OpenTelemetry `LoggerProvider`
(`@opentelemetry/sdk-logs`) — yours, which `app.close()` only flushes, or a `LoggingAdapter` the
application owns (`{ loggerProvider, forceFlush?, shutdown? }`: flushed and shut down). Every entry
beside the `Logger` is a `LogRecord` of the scope `@agboss/core`: `body` the masked message, `severityNumber`,
`severityText`, `timestamp`, and attributes `agboss.log.code`, `service.instance.id`, `agboss.build.id`,
`agboss.tenant.id`, `agboss.root_execution.id`, `agboss.parent_execution.id`, `agboss.run.id`,
`session.id` (the thread), `agboss.workflow.name`, `agboss.step.node_id`, `agboss.step.visit_number`,
`agboss.step.call_id`, `agboss.step.item_index`, `agboss.step.copy_number`, `agboss.lease.token` and
your own `attributes`; with a trace its span context, so the SDK fills `LogRecord.spanContext`. The
interface is structural: `@agboss/core` depends on no `@opentelemetry/api-logs`, and the root import
loads no OpenTelemetry module. A provider that throws is told to the process once.

**`[log.raw-console]`.** A component that writes to the global `console` writes the value as it is,
past the policies and off its trace. `agboss check` warns `[log.raw-console]` for a component that
does — itself, or through a helper module it imports — with the file and line; under `agboss gate`
with `language: { warnings: error }` it fails the gate. A class that `extends Logger` (it is where the
line is written) and a class marked `@AllowAmbientEffects({ reason })` are exempt, as is a local
variable named `console`. `@agboss/core/eslint` has the same rule, `agboss/no-raw-console`, a warning in
`recommended`.

## Files in events, traces and records (#899)

A file in a model request, an event, a trace, the record or a cassette is shown as `{ kind, mediaType,
filename?, sizeBytes, sha256 }` — a content part's bytes and an `FileDto`'s `inline` never leave as text.
An input guardrail's event lists the files it checked the same way (`FileSummary`). See [Files for
models](Files-for-models).
