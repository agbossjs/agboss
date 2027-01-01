# Execution context and observers

This page holds a reference section of the `@agboss/core` README, moved here so the npm page stays short. Back to the [overview](https://www.npmjs.com/package/@agboss/core) · [Home](Home).

Every component reads the execution it runs in through its constructor (#280):
`deps: [ExecutionContext]`, a parameter named `executionContext` — tools, actions, judges and
services alike; there is no `ctx` parameter. It is data only and read-only, and every read gives the
current execution and step (one frame per node visit and per tool call), so it is safe in an
component (one instance for the app) and in parallel branches. One execution has one id: its observer events
(`event.executionId`), `executionContext.executionId`, its record, its trace and its result
(`ExecutionOutput.executionId`) carry the same one, also after a resume. What a node reads comes in its
input — for a model, its input message (each `input` field as `### field (from producer)`), never
through `{{input.…}}` in its instructions (`[prompt.input-in-instructions]`); the context carries no
input and no metadata.

<!-- snippet-context
import { ExecutionContext, Tool } from "@agboss/core";
import { Text } from "@agboss/core/dto";
export class OrderQuery {
  @Text({ prompt: "the order id" })
  orderId!: string;
}
@Tool({
  name: "pay-order-tool",
  description: "Pays the order",
  effect: "at-least-once", reason: "the payment keys on the step's idempotency key, so a repeat is one payment",
  input: OrderQuery,
  output: OrderQuery,
  deps: [ExecutionContext],
})
export class PayOrder {
  constructor(private readonly executionContext: ExecutionContext) {}
// @snippet
}
-->

```ts
execute(query: OrderQuery): Promise<OrderQuery> {
  const { executionContext } = this;
  executionContext.executionId; // unique per execution, the same after a resume (= ExecutionOutput.executionId)
  executionContext.threadId; // the conversation (ExecutionOutput.threadId)
  executionContext.ownerId; // from execute(…, { ownerId }): who the thread belongs to
  executionContext.tenant.tenantId; // the organization, "default" when none is passed
  executionContext.tenant.application.name; // the application level, through the tenant
  executionContext.signal; // aborted by app.cancel(threadId) or the caller's signal
  executionContext.workflow; // { type, name, version, startedVersion, configHash }
  executionContext.step.idempotencyKey; // `${executionId}:${nodeId}:${visitNumber}[:${itemIndex}][:${callId}]`
  executionContext.step.callId; // the tool call's id (undefined outside a tool call)
  return Promise.resolve(query);
}
```

Read outside an execution (in a constructor at start) or after its step ended (a forgotten promise),
the context throws `ExecutionContextUnavailableError` (`context.unavailable`) — never `undefined`.

```ts no-check: the input type comes from the project's generated .agboss/types.d.ts (agboss check)
await app.execute(
  ChatWorkflowStart,
  { text: "Find me a backend job" },
  { threadId, ownerId: userId, signal, tenant: { tenantId: "acme" } },
);
const { cancelled } = await app.cancel(threadId, { tenantId: "acme", ownerId: userId });
```

A thread created with an `ownerId` belongs to it: `execute` on that thread, `resume` and `cancel`
with another owner (or none) throw `ExecutionError.ThreadOwnerMismatch` (`execution.thread-owner-mismatch`) before anything runs or
is read. A thread belongs to its tenant too (#261): its key is `tenantId` + `threadId`, so another
tenant's thread does not exist for the caller. `execute` with a `threadId` the tenant does not have
yet creates that thread — the caller's own, idempotent id (an order number, a ticket), bound to its
`ownerId`; the same id in another tenant is another thread (#262 Q4). An id that cannot be one
(empty, over 200 characters, a control character) is `ExecutionError.InvalidThreadId`
(`execution.invalid-thread-id`); `cancel` of a thread the tenant does not have is `ExecutionError.UnknownThread`.
`resume` and `cancel` take the tenant by its id (omitted → `"default"`), and a resumed execution
runs on the context values it started with. With nothing declared `tenant: { tenantId?, weight? }` is
all there is (`weight`, a whole number from 1 to 1000, default 1, is the tenant's share for #266's
`TenantWeighted`); an application that declares
`@Application({ tenantContext: ShopTenantContext, executionContext: ShopExecutionContext })` — its
own subclasses with DTO field decorators, identity only, never secrets — gets their values typed
per start (`tenant: ContextValues<ShopTenantContext>`, `execution: …`), checked before the first
step (invalid → `validation.dto-invalid`, an `onExecutionRejected`, the field named, never the value) and frozen. Tool arguments a channel shows (and `ExecutionOutput.pending[i].input`) have the input DTO's
`sensitive` fields through their action (`mask(part)` as written, a token or a kind as `<field>`,
#120); the tool itself still gets them whole.

**Pauses (#267).** An execution may wait for several answers at once — one per tool call whose
channel replied `ChannelOutcome.awaitReply()`, in parallel branches too: a paused branch does not
stop its siblings, the execution pauses only when nothing else can move, and `result.pending`
lists every waiting pause (`PendingPause`: `kind`, `respondent`, `target`, `step`, `channel?`, `itemIndex`,
`childExecutionId`, the `input` asked with — and a `toolCall` — read after narrowing on `kind`). A pause is answered by its id, never by its thread —
`app.resume({ pauseId, decision }, options)` — found by `(tenantId, pauseId)` anywhere in the tree
(unknown, or another tenant's → `PauseError.UnknownPause`, `pause.unknown-pause`); with other pauses left the
execution pauses again with the rest; the result carries `threadId` and `executionId`. Who may answer is
the pause target's `respondent`: a `PauseRespondent.Owner` pause lists its `pauseId` in
`result.pending` and is resumed with the thread's `ownerId` (another → `ExecutionError.ThreadOwnerMismatch`); a
`PauseRespondent.Delegate` pause's id is the right to answer it — only its channel got it
(`ask.pauseId`), `result.pending` leaves it out — and it is resumed with `{ actor:
"manager-17" }`, recorded on the pause and in `onExecutionResume`; the other credential (or an empty
`actor`) is `PauseError.PermissionDenied` (`pause.permission-denied`). A pause that names assignees is
answered by one of them only (Wiki → [Pauses](Pauses#who-may-answer-a-pause-that-names-assignees-1520)). The decision is validated before
it is recorded — a `ToolCallApprovalDecisionDto` (`approved`, `reason?`, `overrideInput?`
only with `approved: true`, checked by the tool's input), else `ValidationError.DtoInvalid` and the pause
keeps waiting:

<!-- snippet-context
import type { App } from "@agboss/core";
declare const app: App;
declare const replyKey: string;
-->

```ts
// a webhook: the finance manager pressed "Approve" on the message whose reply key is the pauseId
const result = await app.resume(
  { pauseId: replyKey, decision: { approved: true } },
  { tenantId: "acme", actor: { id: "manager-17" } },
);
```

**Free-text replies (#267 PR 3).** A webhook that only has the person's words passes them as
they are — `app.resume({ pauseId, reply }, options)`, exactly one of `decision` or a non-empty
`reply` — and the pause's target reads them with its `@ChannelInterpreter` (`channelInterpreter` on the
`@ToolApproval` / `@ExternalTask`, one interpreter per target: `[channel.shared-interpreter]`). The interpreter gets the
pause's original question and the reply (`{ ask, reply }`); what it gives is validated like a
decision. An interpreter with a `prompt` (and a `model`) is a **model interpreter** — a chat model answers
through one answer tool, its `prompt` its instructions, the question and the reply in the input
message. For a tool approval the model may be a decision model (Jev, #267 S124): it reads approve / refuse only — one
`Decision.boolean("approved")`, approved when P(yes) > 0.5, the answer `{ approved }` with no `reason`
and no `overrideInput`; a question role (#659), whose answer needs more than a yes / no, cannot
name one (`[channel-interpreter.decision-model]`). Either model's call goes through the provider
its `modelProvider` cascade names, is checked against the tree's budgets first, counted in their ledger at once
and in the execution's spend when the step takes the answer, and traced (`channel-interpreter:<name>`).
A **code interpreter** has no `prompt` and no `model` — the class's `interpret(input)` (`implements
ChannelInterpreterHandler<Self>`, `deps` like any component), created by the container, returns its
outcome (#267 S124): `ChannelInterpretation.understood(decision)` — validated like any decision — or
`ChannelInterpretation.notUnderstood(reason)` for a reply it cannot read (a plain object does not
compile); a `throw` is for an unexpected crash only. Either kind reads in the pause's execution frame — its
`ExecutionContext` has the tenant, the owner and the waiting step, and the rate limits see the
tenant. A model interpreter reads the question and the reply through the application's and the
workflow's PII policies, like an agent: its answer is revealed before it is validated, a token no
map knows is a decline, a block rule throws `PiiError.Refused`. A reply nobody can read — not
understood, a model that gives no answer, an answer the role rejects, a crash — throws
`PauseError.UninterpretableReply` (`pause.uninterpretable-reply`; `reason` says why, `cause` is the error
behind it, if any) and the pause stays pending, so the webhook can ask again or answer with a `decision`; a
`reply` for a role without an interpreter is `PauseError.ChannelInterpreterMissing`
(`pause.channel-interpreter-missing`), the pause untouched.

<!-- snippet-context
import { PauseRespondent, ChannelInterpreter, type App, ToolApproval } from "@agboss/core";
import { Text } from "@agboss/core/dto";
declare const app: App;
declare const replyKey: string;
export class RefundCardInputDto {
  @Text() orderId!: string;
}
-->

```ts
import { inline } from "@agboss/core";
import { hours } from "@agboss/core/units";
@ChannelInterpreter({
  name: "refund-channel-interpreter",
  description: "Turns a manager's free-text reply into a refund decision",
  model: "moonshotai/kimi-k2.6", // a prompt and a model: a chat model reads the reply
  prompt: inline("The manager answered a refund approval in free text. Decide approve / reject."),
})
export class RefundReplyInterpreter {}

@ToolApproval({
  name: "refund-tool-approval",
  description: "Approves card refunds",
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
  channelInterpreter: RefundReplyInterpreter,
})
export class RefundToolApproval {}

// a webhook passes the text as it came
await app.resume(
  { pauseId: replyKey, reply: "ok, refund it" },
  { tenantId: "acme", actor: { id: "manager-17" } },
);
```

<!-- snippet-context
import { PauseRespondent, ChannelInterpreter, ToolApproval } from "@agboss/core";
import { Text } from "@agboss/core/dto";
import { DecisionsDriver, ModelProvider } from "@agboss/core/models";
import { secret } from "@agboss/core";
import { seconds } from "@agboss/core/units";
@ModelProvider({ driver: DecisionsDriver({ apiKey: secret("OPENROUTER_API_KEY"), baseUrl: "https://openrouter.ai/api/v1" }), timeout: seconds(30)})
export class DecisionsModelProvider {}
export class DepositReturnDto {
  @Text() leaseId!: string;
}
-->

```ts
import { inline } from "@agboss/core";
import { hours } from "@agboss/core/units";
// approve / refuse on a decision model: one Decision.boolean("approved") — no reason, no overrideInput
@ChannelInterpreter({
  name: "deposit-channel-interpreter",
  description: "Reads whether a clerk's reply approves a deposit return",
  model: "typesafe/jev-1.13",
  modelProvider: DecisionsModelProvider, // a decision model: its provider's driver is DecisionsDriver
  prompt: inline("The clerk answered a deposit return."),
})
export class DepositReplyInterpreter {}

@ToolApproval({
  name: "deposit-tool-approval",
  description: "A clerk approves deposit returns",
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
  channelInterpreter: DepositReplyInterpreter,
})
export class DepositToolApproval {}
```

A code interpreter returns its outcome: `ChannelInterpretation.understood({ approved: true })` for a
button value it knows, `ChannelInterpretation.notUnderstood("not a button value")` for
anything else (Wiki → Pauses has the whole class).

**Who answered each pause (#267 S107).** `app.resume(…, { record: true })` (or `execute`) returns
`result.record.pauses`: every resolved pause of the tree in the order asked —
`PauseAnswerRecord { pauseId (undefined for a PauseRespondent.Delegate pause), executionId (the
execution it waited in: the root's or a child's), step, target, respondent, channel?, actor (the person), resolution,
askedAt, resolvedAt, decision, asked }` (`asked`, #688: the call as asked, before a reply's
correction), `PauseResolution.Decided`
(`ChannelOutcome.decided`, no pause), `Replied` (`awaitReply()` + `app.resume`), `Withdrawn` (a
sibling branch failed) or `Cancelled` (`app.cancel`, or the tree ended); the decision masked by
the PII policies like the rest of the record, none when withdrawn or cancelled. Each child's record —
`result.children` and `result.record.children` — lists the pauses its own steps asked as
`ChildExecutionRecord.pauses` (#267 S124), a grandchild's in its own record; the root's
`record.pauses` keeps the whole tree's. It is written when
the pause is resolved into the execution records — `ExecutionRecordRepository.savePauseAnswer`, read
back with `findPauseAnswersByTenantIdAndRootExecutionId` — the permanent history, so the retention
below never changes it; the pause records are operational state. A resolved pause
record (`Taken`, `Cancelled`) is kept `@Application({ retention: { pauseRecords } })` — default
`hours(24)` — after it was resolved, then removed by the recovery sweep
(`PausedExecutionRepository.deleteByResolvedAtBefore(cutoff)`, on the `Clock`): within it a late answer
is `PauseError.Closed` (its `reason` and `closedAt`), after it `PauseError.UnknownPause`; a pending pause is never removed. When a tree
ends, its stored paused run is removed and every pause it still has is closed: a waiting one
`Cancelled` (a cancel) or `TreeEnded`; an answered (`Resolved`) one no step took — a cancel that won
over the answer — closed the same way with its answer kept, and the answer log says _not taken_; one
a step marks its answer `Taken` the moment it consumes it, before it acts — so an answer whose tool ran is `Taken`, whatever fails after (#910). A pod that dies in the middle of that is finished by
another instance's sweep; before a closed pause's record is removed, its log entry is written if a
crash lost it.

**Telling the channel and the listeners** (#940). A pause that its channel sent and that closes —
answered (by whom, with the masked answer), expired, cancelled, withdrawn, its tree ended — is told
to that channel through `onPauseClosed(event: ChannelPauseClosedEvent<Role>)` (and an answer never
applied through `onPauseAnswerNotTaken`): a channel that overrides either has a mailbox, the rest
cost nothing. An application lists `@ChannelListener({ name: "…-pause-listener" })` classes in
`@Application({ providers })`; each `implements ChannelListenerHandler` and hears every pause of the
application open (`onPauseOpened`) and close (`onPauseClosed`). Both are written with the pause's
change, in the transaction that makes it, and delivered at least once by any instance — after a crash
too —, in order per pause and receiver, in the pause's execution frame under a timeout (the tool's, or
30 s); a hook that throws or hangs is retried after 1 s, 2 s, 4 s … (at most 5 min), logged
(`pause.notice-failed`), and after `retention.pauseRecords` set aside (`pause.notice-dead`, an
error). Every event carries `deliveryId`: the same on every redelivery, different for every notice —
the receiver deduplicates by it. A listener gets `pauseKey` (a correlation key), never the answering
`pauseId` of a channel pause unless it is declared `includePauseIds: true` — a trusted component that
may answer every channel pause of the application. A receiver's failure never fails a run, a resume
or a cancel; there is no redelivery API.

**A deadline for the answer** (#941). `@ToolApproval({ timeout: hours(24) })` (and `@ExternalTask({ timeout })`) gives every pause of
the target a deadline, fixed when the pause is made (a deploy that changes it never moves an open
pause); the timeout is required, at least `seconds(1)` (`[limits.timeout-invalid]`), and there are no per-step or per-tool overrides.
A run's deadline bounds every pause too: the smaller wins, a tie goes to the run. The deadline is
hard: an answer at or after it is refused with `PauseError.Closed` (`reason: expired`, `closedAt` the
deadline) — atomically in the store, whoever raced — and within seconds the pause timers' expiry look
takes the tree, asks the target's optional `onExpired(ctx)` (`implements
PauseExpiryHandler<Target>`) what the expiry means and records one decision: `PauseExpiration.fail()` —
the step fails with `StepError.PauseExpired` (`step.pause-expired`, `.onError(StepError.PauseExpired, …)`
escalates; inside an agent the whole agent step fails, its spend kept) — or
`PauseExpiration.decide(answer)` — the step goes on with that answer, validated like a resume's and
recorded as answered by the expiry, no person (`PauseResolution.DecidedOnExpiry`; an approval decided
`approved: true` runs its tool with no person having looked). The handler runs under the tree's lease
in the pause's frame under the tool's timeout, once per expiry — again only after a crash before its
decision was recorded — so it must have no effects of its own; a throw, a timeout, a value that is no
expiration or an invalid answer fails the expiry (`PauseError.ExpiryHandlerFailed` as the cause, `pause.expiry-handler-failed`
warned, never its message). A pause the run's deadline bound fails the run with
`LimitError.Deadline` and asks nobody. A cancel always beats an expiry; `result.pending[].expiresAt`
and `agboss describe` show the deadlines. Over A2A the task goes `WORKING`, then `FAILED`
(`step.pause-expired`) or `COMPLETED`.

**Change a pause's deadline, remind before it** (#942, #1307). `await app.setPauseTimeout({ pauseId,
timeout: hours(24), reason }, { actor })` (the `ownerId` for a thread owner's pause: who may answer
may change it) moves an open pause's deadline to `now + timeout` — later or earlier —, and
`timeout: Timeout.None` takes the deadline away; it returns `PauseTimeoutChangeResult`
(`expiresAt?`, `previousExpiresAt?`, each a `Date`, absent when there is none). The target's
`permitTimeoutChange(ctx)` (the actor, the `timeout`, `currentExpiresAt`, the `reason`) is asked first
and only `true` permits: `false`, a throw or a target that cannot be resolved is
`PauseError.PermissionDenied`. The channel's optional `onPauseTimeoutChanged(event)` and a
`@ChannelListener`'s `onPauseTimeoutChanged` hear it; the `reason` and the actor go to the pause's chain of custody.
Refused: a timeout that is no duration of at least `seconds(1)` (`PauseError.InvalidTimeout`), a closed pause
or one past its deadline (`PauseError.Closed`, `reason: expired`), a deadline past the one of the run the
pause was made under or the target's `escalationLimits` — `maxTotalTimeout` counted from the first asking,
`maxExtensions` — (`PauseError.EscalationLimitExceeded`; `Timeout.None` is past any of them), and a pause whose first
`send` is still in flight (`PauseError.UpdateContended`; retry once it returned) — atomically in the store against the
expiry look: one wins. `@ToolApproval({ timeout: hours(24), remindBefore: hours(2) })` makes the
channel's optional `onPauseExpiring(event)` and a listener's `onPauseExpiring` hear "expiring at …"
once per deadline, whatever the number of instances, and again before a new deadline (none when it
is not after now, or when the deadline is taken away) (`[pause.remind-before-invalid]` when `remindBefore` is not
shorter than the `timeout`).

**Reassign a pause** (#946). `await app.reassignPause({ pauseId, assignees: ["deputy-3"] }, { actor })`
(the `ownerId` for a thread owner's pause: who may answer may reassign; `PauseCallerOptions`) moves an
open pause to another addressee of the same channel without running the agent or the step again. The
channel is asked again — `send` gets a new `pauseId`, `ChannelAsk.assignees` and `ChannelAsk.replaces`
(`{ pauseId }` of the old message; both absent on a first send) — and its optional
`onPauseClosed(event)` hears `reason: reassigned` for the old message, in no fixed order: the channel
may edit the old message from `send` or from the notice. The old id answers nothing
(`PauseError.Closed`, `reason: reassigned`); the new pause keeps the deadline (change it separately);
the call returns `PauseReassignment` (`pauseKey` only: the new id is a capability, it goes to the
channel and to a `@ChannelListener({ includePauseIds })`, never to the caller or a log). One implementation
of the role routes on `assignee` (a Slack user, an address, a queue): no other role or implementation.
Refused: a closed pause or one past its deadline (`PauseError.Closed`), an `assignee` that is no key's text
(`ValidationError.DtoInvalid`, `dto: "ReassignPauseRequest"`), another tenant's pause (`PauseError.UnknownPause`); two
reassignments, or a reassignment and an answer, at the same moment: exactly one wins. `send` of the new
pause is at-least-once: an instance that dies, or a channel that fails, between the write and the send is
made up by the pause timers of another instance within a minute.

**Deadlines in working time** (#944). "Approve within 2 hours" means 2 working hours: `timeout`,
`remindBefore` and `setPauseTimeout`'s `timeout` take `workingHours(n)` / `workingMinutes(n)`
(`@agboss/core/units`) beside `hours(n)`. A calendar turns "now + N working time" into a date:
a target's `calendar` — a `@WorkingCalendar({ week: { timeZone, days, hours, breaks, holidays } })` class — a
weekly grid, DST-safe (an instant is working time when its local time lies in `hours` and in no `break` on a
working, non-holiday local date; working time is the real elapsed time of those instants) — or a
`@WorkingCalendar` class (in `providers`) that sees the tenant and the target and may read the application's
own data; each target names its own `calendar`. A request at 17:30 on a Thursday in
Tel Aviv (Sunday to Thursday, 09:00–18:00, lunch 13:00–14:00) is due Sunday 10:30. The deadline is computed
once, when the pause opens, before the channel is asked, into `expiresAt` / `remindAt` — a calendar changed
later does not move open pauses (change their timeouts); a calendar that fails, times out or answers a bad date
fails the step (`StepError.ExternalTask` / `StepError.Agent`, cause `PauseError.WorkingCalendar`) and nobody is
asked; the run's deadline stays wall-clock. A working `remindBefore` needs a working `timeout`
(`[pause.remind-before-working-without-working-timeout]`); a working duration needs a calendar
(`[calendar.required-for-working-duration]`); `[working-calendar.invalid]`.

Before its first step an execution reads each of its budgets (README → FinOps): one exhausted —
the tenant's day spent, say — refuses it with `LimitError.Budget` (`limit.budget`, an
`onExecutionRejected`), before anything is written: no thread (a new one is created once the budgets pass), no record, no model call.

`execute` and `resume` forward `signal`, `onStream` (the answer's text and tool-call events — see
_What `onStream` carries_ below) and
`configurable` (extra LangGraph keys; the framework's own win). There is no untyped `metadata` or
`executionContext` option (#261): what an execution carries is its typed context values — a
channel, a guardrail or any component reads them through its injected `ExecutionContext`
(`this.executionContext.tenant.tenantId`, the project's own fields), and an MCP session
(`connectMcp(app, { endpoint: Mcp, transport, session: { tenant, execution, ownerId } })`) or an A2A call
(`a2aHttpListener(app, { endpoint, authenticator, publicUrl })`, whose authenticator returns them per
request, #387, #808) passes them from its
authenticated caller. `app.cancel(threadId)` aborts a running
run — it stops before its next model or tool call and `execute` resolves with
`ExecutionStatus.Cancelled` — or drops a paused one, whose pauses are withdrawn: their `resume` then
throws `PauseError.Closed` (`reason: "cancelled"`);
`cancelled` is `false` when the thread had neither (a thread the tenant does not have is
`ExecutionError.UnknownThread`). From `app.close()` on, `execute` and `resume`
are refused with `ApplicationStoppingError` (`app.stopping`, an `onExecutionRejected`); running executions
go on and `cancel` still works. An execution tree is moved by one holder at a time (#265, Q58):
`execute` and `resume` hold its lease (`seconds(30)`, renewed every 7.5 s and before every checkpoint
write, released when the pass ends). A `resume` first records its decision on its pause (`Pending →
Resolved`, atomic) — of two resumes of one pause the second gets `PauseError.Closed`
(`reason: "answered"`), as does an answer to a pause its step already took (`Taken`) or one closed
(`Cancelled`: the thread was cancelled, a sibling branch failed, its tree ended) —
with the reason and when it closed, never the pause's id — then waits while another call or instance
holds the lease; the holder continues with every recorded answer of the tree in one pass and, before
the tree rests, takes the answers recorded meanwhile, so the waiting call returns the tree's current
output with its decision taken. An instance that lost the
lease (frozen past it) stops and its call rejects with `ExecutionLeaseLostError`
(`execution.lease-lost`) — no `onExecutionError`, no failed record: the new holder continues (Wiki →
Several-instances).

#### What `onStream` carries

`onStream` carries the **user-facing answer** as it is produced, and nothing else: the text of an
`@Agent`'s own answering model call (`{ kind: StreamEventKind.TextDelta, delta, step }`) and its tool
calls (`{ kind: StreamEventKind.ToolCall, tool, step }`, the tool's name only, never its arguments;
`step` is the model call that asked for it, so a spinner lands on the right branch, #1311). It **never carries** a model the
framework calls for itself — routers, judges (`invoke` and `decide`), guardrails, arbiters, PII
detection models, compaction and memory, rerankers, reply interpreters, launch deciders and eval
judges are silent, and so is a model call any future component makes: the stream is no callback of
the run, so a model does not hear it by inheriting one; only the agent's answering call is marked
to stream (#1004). An agent with an `output` DTO answers with an answer tool, so it streams no
text. Tracing (OpenTelemetry) is separate and still sees every model call. A listener that throws — or
an `async` one whose promise rejects; it is not awaited — never
fails the run and the stream goes on: the first failure of a run is logged once through the
`Logger` (`stream.listener-failed`, Warn, with the run's ids and the error's class, never the event;
later ones of that run are not repeated).

What streams depends on the provider (#1005). An HTTP provider (OpenRouter, any OpenAI-compatible
server) streams the answer token by token: the call goes out as a server-sent stream only for that
answering call in a run that has `onStream`, with `stream_options.include_usage`, so usage, cost and
budgets are exactly a plain call's. A stream that fails before its first text (an `{error}` inside
the 200, a cut) is retried like any failed call (a cut is a `ModelFailure.NetworkError`, which the
default `TRANSIENT_FAILURES` does not list: add it to `retryOn` to retry it); one that fails after
text is not retried — the call fails and counts once in the provider's breaker, never as a success.
A server that ignores `stream: true` and answers a plain JSON completion is read as that completion —
one delta, the plain call's output, usage, cost and finish reason (#1049); a body that is neither a
stream nor a completion (empty, another content type) fails that call like any other failed call,
never as a configuration error.
The provider's `timeout` bounds a plain call's whole attempt — its body too, so a body that stalls after
the headers times the attempt out and is retried as a timeout — and a streamed answer's silence: after the
first content the clock restarts at every chunk, so a stream that is quiet for the `timeout` fails as
`ModelFailure.Timeout` (the text so far is retracted, `StreamDiscardReason.StreamBroken`; no retry, as for a cut; one
breaker failure; the rate-limit room is given back) while a long answer that keeps coming is never
cut by it (#1125).
A transport provider streams the text as it comes when its class has `stream(request)` (#1011): it
returns `{ textStream: AsyncIterable<string>, result: Promise<ModelProviderStreamResult> }` — the
shape of the Vercel AI SDK's `streamText`, its `result` (`{ usage: TokenUsage, cost?, finishReason?
}`, #1311) what `complete()`'s response holds beside its text — each chunk is a
`StreamEventKind.TextDelta`, and the call's usage, cost and budgets are a plain call's. It goes through the same attempt runner as `complete()`: a failure before the first
chunk is retried, a failure after text (a thrown stream, a `result` that rejects) fails the call, is
not retried and counts once in the breaker, a caller's abort is neither. Every wait — for a chunk,
for the `result` after the last one — is bound by the provider's `timeout`; a stall or a `result` that never settles is a `ModelProviderFailureError` (`ModelFailure.Timeout`), and the request's `signal` is
aborted so the SDK stops. `result` must settle when the stream ends, fails or is aborted — after a failure, with what the
call used so far: the provider's rate-limit window counts those tokens. A call with
tools bound (an agent with an `output` DTO, a tool loop) goes through `complete()`: a text stream
carries no tool call; so does a run under `--chaos`. A transport provider without `stream` streams
the whole answer as one delta at the end. A fallback
model's answer streams like the primary's; when the primary dies mid-stream and its breaker opens,
the text so far is retracted (`StreamDiscardReason.StreamBroken`) and the fallback answers from the start. `agboss run`
prints the answer from the result when nothing streamed.

Streamed text is **provisional** (#1006). Every event carries `step: { agent, visit, branch, attempt }` — the visit's node id (a launch copy: `critic-agent#2`), its visit number, the execution
that makes it (a child workflow has its own) and the agent's model call in the visit — so parallel
branches, child executions and agent chains never share a key. When a judge rejects an attempt, a
retry's first model call starts, or the visit fails, a `{ kind: StreamEventKind.Discarded, step, reason }` event retracts everything streamed for that
step (`reason`, a `StreamDiscardReason`: `JudgeRejected`, `ToolTurn`, `InvalidAnswer`,
`StreamBroken`, `Failed`); the next attempt is `attempt + 1`. The text before an ordinary tool call in a turn is retracted too (`ToolTurn`): the turn's text is not the reply. The
deltas of the steps that were not discarded, joined, are the agent's reply. An agent with a
**blocking output check** — an output guardrail, a PII policy with a block rule — has its text held
until its checks passed: a refused answer never reaches the stream, and this cannot be switched off.
The held agent's model call still goes out as a stream on an HTTP provider (its tokens go to the
holding buffer), and the answer reaches `onStream` — and an A2A artifact — in one go once its
checks passed, so the deltas of a held agent joined are its reply like any other's (#1122).
On A2A the output artifact shows one step at a time: a retry or another step starts it anew
(`append: false`), and a task that ends FAILED, CANCELED or REJECTED after streamed text replaces
it with an empty last chunk before its final status. `agboss run` prints `[Retracted: <reason>]`
to stderr.

The stream is **revealed and trimmed as the reply is** (#1007): when the agent has PII policies, a
token the model wrote (`<email:9cf08e2b7a4d1c35>`) is shown as the value the run's map holds, also when the
model writes it in pieces — a `<` is held back only while what follows can still be a token, so a
`<` in code text costs one character of delay; a token the run never minted is shown as its kind
(`<email>`) and the attempt is refused as an invalid answer. Leading whitespace of a reply is not
streamed and trailing whitespace is held until text follows it, so the deltas of the steps that
were not discarded, joined, are exactly `output`.

**Fencing an external write** (#471, #1317c). A step runs at least once: a holder frozen past its lease
may wake and write after the new holder did. Domain code gets no raw fence and no raw transaction:
the lease's `scopeKey` and fencing `token`, the step's `idempotencyKey` and the checks are made by
`Idempotency` — `runOnce` for rows of the application's own database, `sendOnce` for a call that
leaves the system (the key it sends is a 43-character HMAC of them). A write refused because the
lease moved is `ExecutionError.Fenced` (`execution.lease-lost.fenced`, a variant of its own: a hand-over like `ExecutionLeaseLostError`),
found in any cause chain: a hand-over — no `.onError`, no undo, the record stays `running` and the call
rejects with it — and it is kept (#501): a `HandedOver` row of the audit log (`app.auditLogOf`) and
an `onStepHandedOver` (`reason`, `site`, the step, `token`, `observedToken`); an idempotent write's call
is an `IdempotencyRun` row and an `onIdempotencyRun` too (`Ran`, `Replayed`, `Joined`, `Refused`). The
low-level `ExecutionFence` (`scopeKey`, `token`, `assertHeld()`, `renewNow()`, `fencedError()`) is a
type of `@agboss/core/stores`, for a store author. A test freezes a writer with
`testWith(App, { instances: 2 })` and `leases.freeze(apps[0])` on the `VirtualClock`; a unit runner's
step has a held lease (`fence: { token, isLost, renewNowFails }`).

**The idempotent write** (#500) does all of that in one call, for rows in the store's own database —
no fencing or idempotency table of the application's: the application's `Idempotency` (#890, #1317, a
core service a component injects, over the listed `FencedEffectRepository`) `runOnce({ name, ttl,
execute })` checks, in one transaction, the step's lease (not its epoch,
released or expired → `ExecutionError.Fenced`), the scope's high-water mark (a lower token refused
before any key is read, so a zombie never gets the new holder's result), then the step's key —
written before, the stored result comes back (`IdempotencyRunStatus.Replayed`) and `execute` does not run;
else `execute` writes its rows and its result is stored with them (`Ran`). A concurrent call on one key
of one instance gets the first's result (`Joined`); a throwing `execute` rolls everything back. The
built-in store is in memory; the SQLite one of `SqliteDriver` (every store of a `@DatabaseStorage`
shares one backend, #526, #1321) runs `execute` —
asynchronous, as on PostgreSQL and MongoDB — in the file's one `BEGIN IMMEDIATE` transaction, held
behind the connection's mutex (every other statement of the file waits for it, lease renewals
excepted; the hold is capped at 15 s). `execute` is handed no transaction: a repository writes through
`connection.requireTransaction()`, a guarded handle that dies with the attempt and poisons itself on
the first failed statement (`IdempotencyError.TransactionPoisoned`; a `connection.transaction()` inside
is `IdempotencyError.NestedTransaction`):

<!-- snippet-context
import { Action, Idempotency } from "@agboss/core";
import { SqliteConnection } from "@agboss/core/stores";
import { hours, seconds } from "@agboss/core/units";
import { Text } from "@agboss/core/dto";
export class OrderDto {
  @Text() orderId!: string;
}
export class ChargeReceiptDto {
  @Text() chargeId!: string;
}
-->

```ts
@Action({
  timeout: seconds(30),
  name: "charge-order-action",
  description: "Charges the order once per step",
  effect: "at-least-once", reason: "the payment gateway deduplicates on the step's idempotency key, so a repeat is one charge",
  input: { order: OrderDto },
  output: ChargeReceiptDto,
  deps: [Idempotency, SqliteConnection], // the store is the application's: SQLite's here
})
export class ChargeOrderAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly connection: SqliteConnection,
  ) {}

  async execute(input: { order: OrderDto }): Promise<ChargeReceiptDto> {
    const { orderId } = input.order;
    const { result } = await this.idempotency.runOnce({
      name: "charge",
      ttl: hours(24),
      execute: () => {
        // the row and the receipt commit together, with the fencing checks
        const { lastInsertRowid } = this.connection
          .requireTransaction()
          .prepare("INSERT INTO charges (order_id) VALUES (?)")
          .run(orderId);
        return { chargeId: `charge-${String(lastInsertRowid)}` };
      },
    });
    return result;
  }
}
```

Inside `runOnce` only the effect's own write and reads of the same database belong to the transaction. A call that leaves the
process, counts a spend, or starts or moves an execution is refused there with `IdempotencyError.ExternalCallInTransaction`
(`idempotency.external-call-in-transaction`) on every store, before anything is sent or changed, and whatever is configured.
Make it before or after `runOnce`.
Otherwise the transaction, with its database lock, would be held across the
network, and a store may run `execute` again (MongoDB repeats a transient failure), so the call too. Refused are
`sendOnce`, `McpServerClient.call`, `A2AClient`, `Files.save` and `Files.read`, a `@Rag`'s `search`, every model
call (`JudgeChatModel`, `ArbiterChatModel`, `DecisionModel`, `Embeddings`), `SpendRecorder.record` (#1317) and every call of
the application that starts or moves an execution ([App](App), #1894); the refusal rolls the effect back. The rule
is the service's, not the configuration's: it holds as well for files on the local disk or in memory, a SQLite index,
an MCP tool that only reads and a cached answer. Otherwise the code would pass its tests and hold the lock in
production, where the files are on object storage. `Files.fromUrl` only names an address, so it is allowed. Do such
work before `runOnce` and use its result inside; a call that must happen once goes through `sendOnce`. A client of
your own is not seen by this check, nor is a store you inject directly, such as a `FileRepository` past `Files`: for a client, state its `effect` (`"writes-external"`), and an `idempotent` step that calls it
there is refused ([ADR-0041](ADR-0041-A-write-is-checked-twice)).

The call's `maxResultSize` bounds a stored result (default
`kilobytes(64)`, else `IdempotencyError.ResultTooLarge`) and its required `ttl` keeps the result and
its mark (the recovery sweep removes them on the `Clock`; above the lease's 30 s, or `Ttl.Forever`). A store outside the core runs `fencedEffectContract` of
`@agboss/core/testing/contracts`; flow-patterns' credit desk charges this way (its README).

An execution's record is `ExecutionRecordStatus.Running` while its tree moves. **Recovery** (#265):
every instance looks for `running` roots at its start and every 30 s, takes the lease of each whose
holder died (its lease expired) or stopped (released it), and continues it from its last
checkpoint — a decision recorded meanwhile first — so only the interrupted step runs again; a root
started under another config is left to a compatible instance (logged once), unless
`onIncompatibleResume` says `"resume"`. Observers get `onExecutionResume` with
`reason: ResumeReason.Recovered` (`ResumeReason.Answered` for `app.resume`), and the takeover of
the lease is told and kept (#501): `onExecutionLeaseTakeover` names the new holder and token, the
expired holder when the lease store says (`ExecutionLease.takenOverFrom`) and why
(`LeaseTakeoverReason`); the same facts are a row of the audit log, `ExecutionAuditLogRepository`
(a store of the `@DatabaseStorage`), read through the public API
with `app.auditLogOf({ tenantId, rootExecutionId })` while the tree runs and removed after
the storage's required `auditLogTtl`. With the in-memory
defaults nothing survives a restart, so recovery needs a persistent storage — the SQLite one on one
machine. **`app.close()`** stops
the sweep, runs `onStop`, waits for the running executions up to the shutdown timeout —
`@Application({ executionLimits: { shutdownTimeout } })`, `app.close({ timeout })`, default `seconds(25)` — then
interrupts them: each call rejects with `ApplicationStoppingError`, without `onExecutionError`, releases its
lease at once and stays `running`, so another instance continues it without waiting for the lease
to expire. With `handleSignals: true` (default `false`) `createApp` calls `app.close()` on SIGTERM / SIGINT (a second signal interrupts at once)
until the close finishes; `testWith` never listens.

<!-- snippet-context
import type { App } from "@agboss/core";
import { seconds } from "@agboss/core/units";
declare const app: App;
-->

```ts
// one instance of a rolling deploy stops: what still runs after 10 s moves to another instance
await app.close({ timeout: seconds(10) });
```

**Health checks** (#300): `app.checkLiveness()` and `app.checkReadiness()` are the instance's probes
for an orchestrator (Kubernetes, Cloud Run). By default nothing is opened: expose the two methods
from your own server, or use `serveAppHttp(app)` from `@agboss/core/http`. Liveness does no I/O: the instance (`Unhealthy`, `stopping`, from `app.close()`
on), its recovery loop and its pause timers (`Unhealthy` when stopped, or when the last sweep or
tick ended more than three intervals ago on the `Clock`). Readiness adds one `ping()` per storage component (each #265 contract has one — a project's own
implementation adds it; the SQLite ones run `SELECT 1`), every model provider's circuit breaker as
`RateLimitRepository` keeps it (open or half-open → `Degraded`; never a model call), the executions
the framework holds (`Degraded` while any) and the project's
`@HealthCheck`s, listed in `@Application({ healthChecks })` — all at once, each under its timeout
(stores and providers `seconds(2)`). A check that throws or passes its timeout is that component's
`Unhealthy` with its `reason`; neither call ever rejects. The report's `status` is its worst
component's (`HealthStatus.Healthy | Degraded | Unhealthy`), each component has its `name`, `kind`
(`HealthComponentKind`), `status`, `reason` and `duration`
([Wiki → Health-checks](https://github.com/agbossjs/agboss/wiki/Health-checks)).

<!-- snippet-context
import { HealthCheck, HealthCheckResult, Injectable, type App, type HealthReport } from "@agboss/core";
import { seconds } from "@agboss/core/units";
@Injectable()
export class CrmClient {
  ping(): Promise<boolean> {
    return Promise.resolve(true);
  }
}
declare const app: App;
-->

```ts
@HealthCheck({ name: "crm-health-check", timeout: seconds(2), deps: [CrmClient] })
export class CrmHealthCheck {
  constructor(private readonly crmClient: CrmClient) {}

  async check(): Promise<HealthCheckResult> {
    const isReachable: boolean = await this.crmClient.ping();
    return isReachable
      ? HealthCheckResult.healthy()
      : HealthCheckResult.unhealthy("CRM is unreachable");
  }
}

// listed in the application: healthChecks: [CrmHealthCheck]
const liveness: HealthReport = await app.checkLiveness(); // GET /livez → 503 unless Healthy
const readiness: HealthReport = await app.checkReadiness(); // GET /readyz → 503 when Unhealthy
```

In unit tests, `testExecutionContext({ … })` from
`@agboss/core/testing` is a frozen `ExecutionContext`: `new PayOrder(testExecutionContext())`; its
`tenant` and `tenant.application` are set with `{ tenantContext, tenant, application: {
profiles } }`.

Observers are `@Observer` classes registered only in `@Application({ observers: [...] })` (#261) —
one instance each, created by the container at start with their `deps`, called for every execution
of the application, within the `workflows` / `agents` their decorator names
(`@Observer({ workflows: [SupportWorkflow] })`; `nameOf(C)` gives the `name` of any
AGBoss-decorated class); none listed → none is called. Each hook gets one event object, plain data, never the framework's internal state. Every
execution event (`ExecutionEvent`) carries `executionId`, `parentExecutionId`, `rootExecutionId`,
`threadId`, `tenantId` and `workflow` — a `WorkflowRecord` `{ name, version, startedVersion,
configHash }`, no class; a node event (agent, router, tool, model, knowledge base, guardrail, action,
channel, judge, `onValuesOutdated`, `onLaunchItemsTruncated`) adds `step`, a `StepRecord`
(`component` — `{ name, kind, promptHash, schemaHash }`, the join keys of `agboss describe --json`
—, `nodeId`, `visitNumber`, `copyNumber`, `itemIndex`, `idempotencyKey`, `callId`,
`toolLoopIteration`, `validationAttempts`) — the serialized `executionContext.step`. `onExecutionStart` fires at
`execute`, or when a worker begins a root of `app.enqueue` — at least once (a worker that dies before the first checkpoint
leaves the root to another, which tells the start again, #1609): count by `executionId`. An execution that pauses because nothing else can move emits `onExecutionPause` (`event.pending`:
every pause it waits for — again after a partial resume), `app.resume` and recovery emit
`onExecutionResume` (`event.reason`, `event.decision`, `event.actor?.id`), `onExecutionEnd` fires once
when it ends at a finish (`event.finish`: a `ComponentRecord`, `event.output`, `event.spend`) and
`onExecutionError` when it fails (`event.error`) — also after a resume; a cancelled
execution is `onExecutionCancel` (`event.compensations`, `event.spend`), never an error, and a stopped one `onExecutionStop`. A request refused before an
execution starts or is located — another owner's thread, a `resume` of an unknown pause or one no
longer waiting, an
`execute` on an unknown thread or with an invalid input, an exhausted budget, a request after
`app.close()` — emits `onExecutionRejected` (`operation`: `ExecutionOperation.Execute | Resume |
Cancel`, `threadId` when given, `tenantId`, the error's stable `code`, a `message` without the input
values; never an `executionId`) and still throws. A resume refused as incompatible after a deploy
(`ExecutionError.IncompatibleResume`) is an `onExecutionError` on the paused execution; it stays paused. A
write that renews a value of the path scope outdates what was built from the older one:
`onValuesOutdated` fires once per such cascade (the new value, each outdated value with its
`OutdatedReason`; never DTO values), and `result.record.outdatedValues` keeps the values themselves.
Assembly rejects a listed class without `@Observer`, an observer with no hook or with a misspelled
one (`did you mean onToolEnd?`), and two with one name; `onAgentRetry` tells each time an agent
corrects itself (an invalid answer or tool input, a judge's rejection); an
observer that throws is a warning in the application's log (`observer.failed`) and never fails the
execution.

```ts
import {
  Application,
  Observer,
  type AgentStartEvent,
  type ExecutionEndEvent,
  type ExecutionRejectedEvent,
} from "@agboss/core";

@Observer()
export class MetricsObserver {
  onExecutionEnd(event: ExecutionEndEvent): void {
    console.log(`${event.workflow.name} ${event.executionId} (tenant ${event.tenantId}) cost $${event.spend.totalUsd}`);
  }
  onAgentStart(event: AgentStartEvent): void {
    console.log(`${event.step.component.name} visit ${event.step.visitNumber} of ${event.executionId}`);
  }
  onExecutionRejected(event: ExecutionRejectedEvent): void {
    console.log(`${event.operation} refused for ${event.tenantId}: ${event.code}`);
  }
}

@Application({
  name: "metrics-application",
  version: "1.0.0",
  workflows: [],
  observers: [MetricsObserver], // the only place observers are registered
})
export class MetricsApplication {}
```

### The framework's log

The framework logs through the application's `Logger` (#261) — infrastructure like the `Clock`:
the built-in `ConsoleLogger` writes one line per entry to standard error; your own `extends Logger`
(`write(entry: LogEntry)`) goes in `@Application({ providers })`. At start, once, it logs only what
the decorators say — what started, and the worst case of one call of each start in counts — then
the startup warnings; no project code is called (no `maxSpend()`), nothing per tenant:

```text
15:02:11 INFO  Started job-scout-application 1.0.0 — profiles prod, host scout-7f3a, process 41237
15:02:11 INFO  Worst case of one chat-workflow-start call: 1 workflow execution, 1 at the same time, 12 agent and router steps
```

`agboss check` prints the same worst case, from the same decorators, with how each number is made
up (#268) — `maxItems`, `maxConcurrency`, `maxSteps` or the longest path, `maxDepth`; `agboss
describe` prints it under each workflow's limits:

```text
Worst case of one vendor-screening-workflow-start call
  workflow executions     21  1 vendor-screening-workflow + 20 vendor-check-workflow (maxItems 20)
  at the same time        4   1 vendor-screening-workflow + 3 vendor-check-workflow (maxConcurrency 3)
  agent and router steps  22  2 in vendor-screening-workflow (longest path) + 20 × 1 in vendor-check-workflow (longest path)
  nesting depth           2   vendor-screening-workflow → vendor-check-workflow
```

While it runs it logs only problems of the system — `LogLevel.Warn` at risk (a recovery left to a
compatible instance, an observer that threw), `LogLevel.Error` broken (a failed recovery, a failed
close) — each with its stable `code` and the `executionId` / `tenantId` it is about. One execution's
details are its trace, a tenant's spend is the cost ledger, a rejected execution is an observer
event. The startup warnings (`app.warnings`) include the **assembly warnings**: tenant or
application budgets on the built-in in-memory cost ledger (`[application.in-memory-cost-ledger]`:
each instance counts on its own, the counters reset on restart) and pauses possible with the
built-in in-memory paused executions or checkpoints (`[application.in-memory-pauses]`) — errors
under `language: { warnings: error }` in `gates.yaml`, silent in tests (`testWith` logs no start and no warning; an unlisted
logger is silent there).
