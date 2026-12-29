# Pauses

A pause waits under a **pause target** (#1307): a tool that needs a decision names its
`@ToolApproval` ([Tools → Approval channels](Tools#approval-channels)), and a workflow that needs a
person's typed answer asks an `@ExternalTask` from a flow step
([below](#a-question-the-workflow-asks-toexternaltasktask-659), #659). The target says what is asked, who may
answer (`respondent`) and for how long (`timeout`); the **channel** — a `@Channel({ target })` class — is only
the transport that tells the people. When the channel answers `ChannelOutcome.awaitReply()` — or an `Owner`
target has no channel — the call or the step **pauses** until someone answers it.
An execution may wait for **several answers at once** — parallel branches each pause on their own —
and each pause is answered **by its id** (#267). How a pause maps onto LangGraph and the agent's
loop: [Pause seam](Pause-seam).

> A runnable example: `examples/flow-patterns/src/approvals/` — two approvals at once, answered in
> the terminal ([Example](Example#flow-patterns-a-review-loop-and-a-code-router), #346).
>
> A committee of `@ExternalTask`s in `.inParallel([…])`, one pause each, counted by an arbiter:
> `examples/flow-patterns/src/committee/` ([Parallel → External tasks in a launch](Parallel#external-tasks-in-a-launch-1306), #1306).

## A pause stops only those who cannot go on without it

A paused branch of a [parallel launch](Parallel) does not stop its siblings: they run to their end
in the same pass (a paused branch frees its `maxConcurrency` slot), and the execution rests only
when nothing else can move — the join waits only for the paused ones. `result.pending` lists every
waiting pause, one `PendingPause` each:

| Field                       | What it is                                                                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `kind`                      | `PauseKind.Approval` (a tool call) or `PauseKind.ExternalTask` (an external task's step, #659)                                                                                       |
| `pauseId`                   | what `app.resume` takes — only for a `PauseRespondent.Owner` pause (below)                                                                                                           |
| `respondent`                | who may answer it: `PauseRespondent.Owner` or `PauseRespondent.Delegate` (its target's); who answered is `actor` (a `PauseActor`, #1307)                                             |
| `step`, `target`, `channel` | the step that asks — the agent whose tool call waits, or the external task's step —, the pause target it waits under, and the channel asked (absent for an owner's target with none) |
| `itemIndex`                 | the item of a per-item launch it waits in — no copy of the item                                                                                                                      |
| `childExecutionId`          | the child execution it waits in ([Workflow as a step](Workflow-as-a-step#at-run-time)); `undefined` in the root                                                                      |
| `input`                     | what it asks: an approval's tool arguments, or an external task's input, as `Readonly<Record<string, unknown>>`; `sensitive` fields masked                                           |
| `toolCall`                  | an approval only: the call it waits on, `{ callId, tool, summary? }`                                                                                                                 |
| `assignees`, `externalRef`  | who it is for (a 1-of-N pool), and the id its channel's system gave it (a ticket key)                                                                                                |
| `trail`                     | its chain of custody, newest last: `opened`, then one entry per reassignment (who, when, to whom, why)                                                                               |

The fields every kind has are `PendingPauseBase`; `PendingPause` is `PendingApproval |
PendingQuestion`, told apart by `kind`. Narrow on `kind` before reading `toolCall`: only an approval has one;
`input` is on every pause —

```ts
import { PauseKind, type PendingPause } from "@agboss/core";

export function describePause(pause: PendingPause): string {
  if (pause.kind === PauseKind.Approval) return `${pause.step} calls ${pause.toolCall.tool}`; // typed
  const fields: Readonly<Record<string, unknown>> = pause.input; // the arguments or the task's input, masked
  return `${pause.step} asks ${JSON.stringify(fields)}`;
}
```

A pause inside a child workflow is its root's: it is listed in the root's `pending` (with the
child's `childExecutionId`, and for a per-item child its `itemIndex`), several children may wait at
once, and `app.resume({ pauseId, decision })` answers it like any other — the child goes on with the
id it paused with, then its parent.

`status` is `ExecutionStatus.Paused` while `pending` is not empty; a finished execution has
`pending: []`. `onExecutionPause` (`event.pending`) fires each time the execution rests because
nothing else can move — again after a partial resume when others remain; a branch re-entering its
own waiting pause fires nothing.

## Answering a pause: `app.resume({ pauseId, decision }, options)`

<!-- snippet-context
import type { App } from "@agboss/core";
declare const app: App;
declare const replyKey: string;
-->

```ts
// a Slack webhook: the finance manager pressed "Approve"; the message's reply key is the pauseId
const result = await app.resume(
  { pauseId: replyKey, decision: { approved: true } },
  { tenantId: "acme", actor: { id: "manager-17" } },
);
console.log(result.threadId, result.executionId, result.pending.length);
```

- **By its id, always** — one way, also when there is only one pause, and without a `threadId`: the
  pause is found by `(tenantId, pauseId)` anywhere in the execution tree (a parallel branch, a child
  at any depth) and the runtime wakes the chain up to the root. An unknown id, or another tenant's,
  is the same `PauseError.UnknownPause` (`pause.unknown-pause`), with no hint that the id exists elsewhere.
- **The rest keep waiting**: with other pauses left the execution pauses again with them
  (`status: Paused`, the rest in `pending`); the last answer lets it go on to its finish. The result
  carries `threadId` and `executionId`, so a webhook that needs them gets them back.
- **The decision is validated before it is recorded**: a `ToolCallApprovalDecisionDto` —
  `approved`, `reason?`, `overrideInput?` (only with `approved: true`, and a valid input of the
  tool) — else `ValidationError.DtoInvalid` and the pause keeps waiting. A key the answer does not have, at any depth,
  is refused too, never dropped: a misspelt `overrideInput` would approve the call uncorrected. That holds for every answer
  from outside, an external task's `output` DTO included: `app.resume` and `app.enqueueResume`, a channel's `poll()`, a reply's
  interpreter, an expiry handler's `decide(…)` (the expiry then fails), and a
  channel's `ChannelOutcome.decided(…)` (the step fails). Approved → the tool runs once (with the
  `overrideInput`, if given); rejected → the model reads `Tool error: the call was rejected by
<who answered>[: <reason>]`.
- `app.cancel(threadId)` stays by thread, not by pause: the execution that waits on the thread is cancelled and its pauses
  are withdrawn. When two executions wait on one thread, a call ends one of them, usually the newer one, and answers
  `cancelled: true`; the other one keeps waiting. Call it again to end that one too. `app.stop` does the same.

## Who may answer a pause that names assignees (#1520)

A pause with `assignees` (its target's `assign()`, a reassignment, the hold policy's ask) is answered by one of them only,
whichever way the answer comes: `app.resume`, `app.enqueueResume`, a channel's button or thread, a `poll`. Anybody else is
`PauseError.PermissionDenied`, refused before the answer is read, and the pause stays pending. Reassigning it and changing its
deadline follow the same rule, unless the target has `permitReassign` or `permitTimeoutChange`, which then decides.

| An entry of `assignees`                       | Who may answer                                                                                     |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `"U04DESKLEAD"`, `{ id: "U04DESKLEAD" }`      | that person: `actor.id` is compared as it is. A text is always a person, however it looks          |
| `{ group: "C0APPROVALS" }`                    | whoever the pause's channel **verified** as a member: of a chat, a channel, a user group, a team   |
| `{ id, orgId: "T01" }`, `{ group, orgId }`    | the same, of that organisation only (a Slack workspace); one `orgId` holds for the whole list      |

- **Nobody in particular** is no `assignees` at all: `assign()` returns `undefined`. An empty list is an error, never "everybody".
- **A membership is proved by the channel, never claimed.** A channel package gives the actor as
  `verifiedActor(actor, { groups })`; a `groups` field in an actor, an option or a request's body proves nothing.
- **A group is only as closed as its chat.** For Telegram the proof of membership is that the answer came from the group's chat, so in a
  **public group everybody who can act there can approve**, also somebody who has just found it. To limit who answers, name the
  persons (`assignees: ["123456789"]`) in place of the group, or use a private group; that one is as closed as its invite link, for
  whoever has the link can join. A public Slack channel is the same within its workspace: whoever joins it is a member. A Slack Connect
  channel has members of other organisations too: name an `orgId` to keep them out.
- **What a channel verifies is said in `verifies`** on the `@Channel` class: `{ groups: true }`, `{ orgs: true }`, or
  `{ orgId: "T01" }` for a channel that serves one organisation — then every person who acts through it must be of it, on a
  pause for nobody in particular too. A pause for a group or an organisation its channel does not verify fails at the ask
  (`PauseHookError`), and a reassignment to one is `PauseError.IncompatibleTarget`: it would wait for nobody.
- **A pause keeps its organisation** wherever it is moved: also when the new list names none, when it is released, or on
  another channel or target. A list that names an `orgId` changes it; `anyOrg: true` drops it.
- **A target with `permitAnswer` decides alone** (the hold policy's ask has its own `ask.permitAnswer`): it is told `assignees`,
  `assigneeGroups` and `assigneeOrgId` and may let others answer, or fewer. A channel's own `orgId` holds all the same.
- **Give the hooks a time limit.** `permitAnswer`, a directory and an interpreter are cut by `defaults.actions.timeout`, which has no
  built-in value. Without it a hook that never returns lets nobody in, and holds the channel's webhook open for as long.
- **A closed pause is closed to everybody.** Whoever has its id is told that it is closed and how (answered, expired, reassigned),
  also a person it was not for, never by whom or with what. A call that names nobody (`actor.id` empty, `ownerId` for `actor`) is the caller's fault, not the person's:
  `channelRefusalOf` gives `not-possible-now`, never `wrong-person`.
- **An operator** overrides the rule with `anyAssignee: true` beside their `actor` (`--any-assignee`), on `app.resume`,
  `app.enqueueResume`, `app.reassignPause` and `app.setPauseTimeout`. Let only an authenticated and authorised operator reach it;
  the target's hooks are asked as ever. On the remote control plane it needs the grant `override-assignee`
  ([Context and authorization](Context-And-Authorization#what-an-operator-may-change)).
- **What is not found refuses.** Where the pause's target or channel is not in the build that takes the answer (renamed,
  removed, the other build of a rolling deployment), who may answer is unknown: `PauseError.PermissionDenied`, the pause stays
  open, and `pause.channel-not-found` is logged. Answer on the build that has it, or move the pause to a channel this one has:
  `app.reassignPause({ pauseId, channel, assignees }, { actor, anyAssignee: true })`.
- An answer that names nobody (a `poll` of a CI run) is the application's own, and is refused on a pause that is assigned.

A thread owner's pause is answered by the owner. `agboss db check` lists the open pauses that name persons, so that one an older
build opened for a chat's or a team's id does not wait in silence.

## Answering with free text: `app.resume({ pauseId, reply }, options)`

A webhook that only has the person's words — a Slack thread reply, a mail — passes them as they
are; the pause's target reads them with its **reply interpreter** (#267 PR 3), named on the target:

<!-- snippet-context
import { inline, PauseRespondent, ChannelInterpreter, type App, ExternalTask, ToolApproval } from "@agboss/core";
import { Integer, Text } from "@agboss/core/dto";
import { hours } from "@agboss/core/units";
declare const app: App;
declare const replyKey: string;
export class RefundCardInputDto {
  @Text() orderId!: string;
  @Integer() amountCents!: number;
}
-->

```ts
@ChannelInterpreter({
  name: "refund-channel-interpreter",
  description: "Turns a manager's free-text reply into a refund decision",
  model: "moonshotai/kimi-k2.6",
  prompt:
    inline("The manager answered a refund approval in free text. Decide approve / reject and any changed amount."),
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

// the webhook passes the text as it came; the result is the same as with a decision
await app.resume({ pauseId: replyKey, reply: "ok, but only half" }, { tenantId: "acme", actor: { id: "manager-17" } });
```

- **Exactly one of `decision` or `reply`** — by types (`ResumeRequest = DecisionResumeRequest |
ReplyResumeRequest`) and at run time: both, or an empty `reply`, is `ValidationError.DtoInvalid` before the
  pause is looked up. The credential (`ownerId` / `actor`) is checked as for a decision.
- **The interpreter gets the pause's original question and the reply** — `{ ask, reply }`, where the
  amount to halve is in `ask.arguments` — and what it gives is validated like a decision (the target's
  answer DTO: `ToolCallApprovalDecisionDto` for an `approves` role, `overrideInput` checked by
  the tool's input). Code downstream decides by types, never by the text.
- **A model interpreter** (an empty class, `@ChannelInterpreter({ prompt, model? })`) — a chat model answers through one answer tool of the target's answer DTO; its
  static `prompt` are its instructions, the question and the reply come in the input
  message (`### ask` / `### reply`, #270 Q51). For a tool approval (#648) the answer tool describes
  `overrideInput` by the approved tool's input, every field optional: the fields the reply
  changes, laid over the call's own arguments (`ask.arguments`) before validation — "ok but only up
  to $500" is `{ approved: true, overrideInput: { amountUsd: 500 } }`. Beside it the model has
  `answer-reply-interpreter-not-understood-dto` (`ReplyInterpreterNotUnderstoodDto { reason }`,
  `@agboss/core/dto`) for a reply that does not answer ("🤷", off topic): never a refusal — the pause
  stays `Pending`, `PauseError.UninterpretableReply.reason` is "the reply does not answer the question:
  <its reason>", as a code interpreter's `notUnderstood`. One call per move (`parallel_tool_calls:
false`); a "not understood" call wins over an answer beside it. The framework's instructions
  and tools (#688) make a one-line `prompt` enough on a cheap model: for a tool approval the
  answer tool names three decisions — `approve` (the call as it is: a plain yes, or a limit at or
  above the call's value; a correction beside it is dropped), `approve-with-changes` (with
  `overrideInput`: "yes, up to $900", "ok but max 900", "да, но не больше 900 долларов", "כן, עד
  900 דולר" on a $1,200 call → 900) and `refuse` (a no, with or without a reason) — mapped onto
  `ToolCallApprovalDecisionDto` (a scripted answer in the DTO's own shape is read as it is); no yes
  or no, a maybe, a question back is not understood. The model's answer is checked for its shape,
  failing closed: the tool's schema is strict, an unknown decision or `approve-with-changes` without
  a correction is not understood, an `approved` beside a decision is no answer (the decision alone
  sets it), a correction keeps the call's shape — no new key at any depth, no other kind of value,
  no list of another length; nested objects are laid over the call's —, and every decision's
  `overrideInput` pass the tool's own input strictly (an unknown key at any depth is refused,
  never dropped). The kept record keeps the call as asked (`asked`) beside the decision. A
  `@ToolApproval` with **no `input`** (it gates any tool, so the call's shape is unknown — #1656) is
  read as an approval too, with the decisions `approve` and `refuse` only and no `overrideInput`: a yes
  with a limit or a change ("ok but only up to $500") is not understood, never an approval of the call
  as asked; name an `input` on the approval to get capped approvals. Tests:
  `mockModel(I).thenReturn(replyWith(ReplyInterpreterNotUnderstoodDto, { reason }))`. **For a tool approval the model may be a decision
  model** (Jev, #267 S124 a): it reads approve / refuse only — one `Decision.boolean("approved")` about
  the question and the reply (the same input message, as the decision's state), the interpreter's
  `prompt` after the framework's question as its instructions; approved when P(yes) > 0.5, the
  answer `{ approved }` — never a `reason` or `overrideInput`; an external task's interpreter
  on a decision model is `[channel-interpreter.decision-model]` (#659: its answer needs more than a
  yes / no). For an external task the model's answer tool is the target's `answer` DTO's, the system
  message asks for the fields the reply gives, and nothing is laid over a call. Either
  model's call goes through the provider its model
  reaches by the `modelProvider` cascade (`[model.missing-provider]` like any model), is checked against the tree's budgets
  before it is made (an exhausted one → `LimitError.Budget`, the pause untouched), is counted in
  their ledger at once and in the execution's `spend` when the step takes the answer — once — and is
  traced under the pause's execution (cost caller `channel-interpreter:<name>`). Its model reads the
  question and the reply through the application's and the workflow's PII policies (#120), like an
  agent's: a `tokenize()` value is a token for the model, its answer is revealed before it is
  validated (the tool gets the real value), a token no map knows is a decline (the pause stays
  `Pending`), a `block` value in them throws `PiiError.Refused`.
- **A code interpreter** (`@ChannelInterpreter({ deps? })`, no `prompt`, no `model`; `implements ChannelInterpreterHandler<Self>` is optional, the decorator checks the signature) — `interpret(input:
InputOf<Self>)` returns its outcome (#267 S124 b), sync or as a promise —
  `ChannelInterpretation.understood(decision)` (`OutputOf<Self>`, validated like any decision) or
  `ChannelInterpretation.notUnderstood(reason)` for a reply it cannot read; a plain object does not
  compile (the pattern of `ChannelOutcome` and `JudgeVerdict`). Typed by the generated
  `.agboss/types.d.ts`; `deps` like any component, created by the application's container. A `throw`
  is for an unexpected crash only: it is unreadable too, the thrown error its `cause`.
- **Either kind reads in the pause's execution frame**: an injected `ExecutionContext` reads the
  pause's execution — its `tenant`, `ownerId`, the execution's own fields — and the waiting step
  (`step.nodeId`, `step.callId`, its idempotency key), so the provider's rate limits see the tenant.
- **The pause survives a bad reply**: interpretation runs before the pause is closed. A reply that
  cannot be read as a valid answer — a code interpreter's `notUnderstood`, a model that gave no
  answer, an answer invalid for the target, an interpreter that crashed — throws
  `PauseError.UninterpretableReply` (`pause.uninterpretable-reply`; `reason` — the interpreter's own, or
  the error's message — and `cause` when an error is behind it), and the pause stays `Pending`: ask
  for a clearer answer, or answer with a `decision`. A `reply` for a target without `channelInterpreter` is
  `PauseError.ChannelInterpreterMissing` (`pause.channel-interpreter-missing`), the pause untouched.
- Assembly checks, all at once with the channel rules: `[name.not-kebab-case]`,
  `[channel-interpreter.not-an-interpreter]` (a `channelInterpreter` class without `@ChannelInterpreter`),
  `[channel-interpreter.no-interpret-method]`, `[channel.shared-interpreter]` (one class in two roles).

Both new forms side by side — a decision model for a deposit return, and an owner's buttons read by
code:

<!-- snippet-context
import { inline, Agent, Channel, ChannelOutcome, DecidedBy, Injectable, PauseRespondent, ChannelInterpretation, ChannelInterpreter, Tool, Workflow, WorkflowFinish, WorkflowStart, onStart, type ChannelAsk, type InputOf, type OutputOf, type ChannelInterpreterHandler, ExternalTask, ToolApproval, Ttl } from "@agboss/core";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "@agboss/core/dto";
import { hours } from "@agboss/core/units";
import { DecisionsDriver, ModelProvider } from "@agboss/core/models";
import { secret } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import { days } from "@agboss/core/units";
@ModelProvider({ driver: DecisionsDriver({ apiKey: secret("OPENROUTER_API_KEY"), baseUrl: "https://openrouter.ai/api/v1" }), timeout: seconds(30)})
export class DecisionsModelProvider {}

export class DepositReturnDto {
  @Text({ prompt: "the lease whose deposit is returned" })
  leaseId!: string;
}
export class ExpenseDto {
  @Text({ prompt: "what the expense is for" })
  purpose!: string;
}
export class DeskDoneDto {
  @Text()
  status!: string;
}
-->

```ts
// approve / refuse on a decision model: one Decision.boolean("approved"), no reason, no overrideInput
@ChannelInterpreter({
  name: "deposit-channel-interpreter",
  description: "Reads whether a clerk's reply approves a deposit return",
  model: "typesafe/jev-1.13",
  modelProvider: DecisionsModelProvider, // a decision model: a provider with a DecisionsDriver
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

// by code: the chat app sends a button's value back — {"approved":true}; anything else is not understood
@ChannelInterpreter({
  name: "expense-channel-interpreter",
  description: "Reads an expense button's value",
})
export class ExpenseReplyInterpreter implements ChannelInterpreterHandler<ExpenseReplyInterpreter> {
  interpret(
    input: InputOf<ExpenseReplyInterpreter>,
  ): ChannelInterpretation<OutputOf<ExpenseReplyInterpreter>> {
    const value: unknown = JSON.parse(input.reply); // a text that is no JSON: a crash
    if (typeof value !== "object" || value === null || !("approved" in value))
      return ChannelInterpretation.notUnderstood(`not an expense button: ${input.reply}`);
    return ChannelInterpretation.understood({ approved: value.approved === true });
  }
}

@ToolApproval({
  name: "expense-tool-approval",
  description: "The thread's owner confirms an expense with two buttons",
  respondent: PauseRespondent.Owner,
  timeout: hours(24),
  channelInterpreter: ExpenseReplyInterpreter,
})
export class ExpenseToolApproval {}

@Channel({ name: "desk-deposit-approval-channel", description: "Asks the clerk on duty", target: DepositToolApproval, ttl: hours(1) })
export class DeskDepositApprovalChannel {
  send(_ask: ChannelAsk<DepositToolApproval>): Promise<ChannelOutcome<DepositToolApproval>> {
    return Promise.resolve(ChannelOutcome.awaitReply()); // posts the question, keyed by pauseId
  }
}

@Channel({ name: "button-expense-approval-channel", description: "Shows the owner two buttons",
  target: ExpenseToolApproval, ttl: hours(1),
})
export class ButtonExpenseApprovalChannel {
  send(_ask: ChannelAsk<ExpenseToolApproval>): Promise<ChannelOutcome<ExpenseToolApproval>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Tool({
  name: "return-deposit-tool",
  description: "Returns a deposit",
  effect: "at-least-once", reason: "the payment service takes the call's idempotency key, so a repeat is one return",
  input: DepositReturnDto,
  output: DeskDoneDto,
  approval: DepositToolApproval,
})
export class ReturnDepositTool {
  execute({ leaseId }: DepositReturnDto): Promise<DeskDoneDto> {
    return Promise.resolve({ status: `returned the deposit of ${leaseId}` });
  }
}

@Tool({
  name: "book-expense-tool",
  description: "Books an expense",
  effect: "at-least-once", reason: "the expense system takes the call's idempotency key, so a repeat is one expense",
  input: ExpenseDto,
  output: DeskDoneDto,
  approval: ExpenseToolApproval,
})
export class BookExpenseTool {
  execute({ purpose }: ExpenseDto): Promise<DeskDoneDto> {
    return Promise.resolve({ status: `booked ${purpose}` });
  }
}

@Agent({
  name: "office-agent",
  description: "Returns deposits and books expenses",
  prompt: inline("Do what is asked."),
  model: "moonshotai/kimi-k2.6",
  tools: [ReturnDepositTool, BookExpenseTool],
})
export class OfficeAgent {}

@WorkflowStart({ name: "office-workflow-start", description: "A request", input: WorkflowStartTextDto })
export class OfficeWorkflowStart {}

@WorkflowFinish({ name: "office-workflow-finish", description: "The answer", output: WorkflowFinishTextDto })
export class OfficeWorkflowFinish {}

@Workflow({
  name: "office-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(OfficeWorkflowStart)
      .toAgent(OfficeAgent)
      .toFinish(OfficeWorkflowFinish),
  ],
})
export class OfficeWorkflow {}
```

### A reply interpreter reads intent — it is not a guardrail

**A reply interpreter may change approved arguments within the call's DTO; put money limits in a
guardrail or the action.**

A reply interpreter turns a person's words into a decision on the call: approve, approve with a
change, refuse, or not understood. It does not judge whether that decision is allowed. "Never above
the amount the agent asked", "only in the call's currency", "never below 0" are rules of the call,
and they hold only where every approval passes — whoever or whatever approved it, a button, a
script, a model reading free text. Put them there: a tool interceptor's `@BeforeTool` / `beforeAnyTool` sees the
call as it runs, after the approval and with any correction laid over it, and
`ToolCallDecision.block(reason)` fails the step with `StepError.ToolBlocked` before the tool runs; or
the tool's (or action's) own check, and `min` / `max` on the input DTO's field for a plain bound,
which the corrected call is validated against. This is deliberate, not a gap the framework leaves to fill later: "a raise",
"another currency" or "too much" is a rule of the business, and only a check every approval passes
holds it — one inside the interpreter would hold for free text and miss a button, a script or a
channel's `decided(…)`. A raise a reply made is auditable: the execution record's pause keeps the
call as asked (`asked`) beside the call as it ran (`decision`).

<!-- snippet-context
import { ToolCallDecision, ToolInterceptor, type ToolCallContext } from "@agboss/core";
-->

```ts
@ToolInterceptor({
  name: "payout-limit-tool-interceptor",
  description: "Blocks a payout above the treasury's limit, whoever approved it",
})
export class PayoutLimitToolInterceptor {
  beforeAnyTool({ input }: ToolCallContext): ToolCallDecision {
    const amount =
      typeof input === "object" && input !== null && "amountCents" in input ? input.amountCents : 0;
    return typeof amount === "number" && amount > 150_000
      ? ToolCallDecision.block("a payout above $1,500")
      : ToolCallDecision.allow();
  }
}
// @Tool({ …, toolInterceptors: [PayoutLimitToolInterceptor] }) on the payout tool
```

The payment guarantees do not depend on the interpreter: an idempotent write still runs once per step,
an outbound call is still sent once per key and recovered, one business key is still charged once
([Payments](Payments), [Guarantees](Guarantees)) — whatever the interpreter read.

## A question the workflow asks: `.toExternalTask(Task)` (#659)

An **external task** — `@ExternalTask({ name: "…-external-task", description, input: AskDto, output:
AnswerDto, respondent, timeout, channelInterpreter?, maxVisits? })` on an empty class — is asked by a
flow step: `.toExternalTask(Task)` (or `onExternalTask(Task)…` for its own
path, a question asked again on a cycle; `maxVisits` its limit there). The task is the step's node
(`ComponentKind.ExternalTask`; its name ends with `-external-task`, `[name.kind-suffix]`); the step reads one
`AskDto` from the path (`[input.missing-on-path]` when none comes), asks its channel —
`send({ pauseId, input })`, the `sensitive` fields masked — and gives the answer as its
value for the steps after it. The channel is a `@Channel({ target: Task })` class; an `Owner` task with none
waits for `app.resume` (channel-less). Everything else is a pause like an approval's:

- `ChannelOutcome.awaitReply()` pauses: `result.pending` lists it with `kind: PauseKind.ExternalTask`,
  `step` the question step, `input` the masked question; `ChannelOutcome.decided(answer)` goes on at once
  (`PauseResolution.Decided`).
- `app.resume({ pauseId, decision })` — the decision validated as `AnswerDto` before anything is
  recorded (`ValidationError.DtoInvalid`, the pause still pending); `{ pauseId, reply }` — read by the target's
  interpreter into `AnswerDto` (not understood → `PauseError.UninterpretableReply`, still pending; no
  interpreter → `PauseError.ChannelInterpreterMissing`). Who may answer is the target's `respondent`, checked as above.
- Exactly one answer wins (`PauseError.Closed` for the second, at the same time too); another instance
  continues it from the checkpoint and the channel is not asked again; `app.cancel` withdraws it
  (its channel's `onPauseClosed` told); `retention.pauseRecords` and `result.record.pauses` as for any
  pause — the record's `kind` is `PauseKind.ExternalTask` (stored, never inferred), its step the
  question's (`component.kind: "external-task"`, no `callId`).
- The step is code, no model: no step slot, not one of `maxSteps`; the execution's budgets are
  checked before it asks (a question when the money is gone asks nobody), its holder's fence right
  before `send` (a holder past its lease asks nothing). A `send` that throws, or a `decided(…)` that
  is not an `AnswerDto`, is `StepError.ExternalTask` (`step.external-task`, a `StepError`; `question`
  the step, also in `details`) — `.onError(E, …)` right after `.toExternalTask(Task)` takes it.
- **As an `.onError` side-path start (#933):** `.onError(E, toExternalTask(Task)…)` — an
  external task's step handles the failure (the escalation "the manager did not answer, ask the
  director"); it reads its `ask` from the path as it stood before the failed step, and its answer goes
  on the path. One task is one node: its `maxVisits` counts the main path and the side path together.
  A side path that can catch a limit (`LimitError`, `LimitError.Budget`, `AGBossError`, …)
  still leads only to actions and finishes: a question there is `[graph.limit-handler-uses-model]`
  (a reply interpreter may call a model).
- The generated tables type the task as `{ input: AskDto; output: AnswerDto }`, so the channel's
  `ask.input` and `decided(…)` are typed; the interpreter's `InputOf` is `{ ask: AskDto; reply }`,
  its `OutputOf` `AnswerDto`. The step's own `InputOf<Role>` is `{ ask: … }` (#802), the target's
  `ask` read from the path. `agboss describe` prints the task with `asked at <step> (<workflow>)`.
- A tool that names an external task as its `approval` is `[channel.wrong-tool]` — an agent asks one by listing the
  task itself in its tools ([below](#an-agent-asks-an-external-task-as-a-tool-712)).

## An agent asks an external task as a tool (#712)

When the model should decide **whether** and **when** to ask, the target goes in the agent's tools —
`@Agent({ …, tools: [SpendingLimitExternalTask, OrderTool] })`. The model sees a tool named the target's
name (`spending-limit-question`), described by the target's description, its input the target's `ask`;
it calls it like any tool, and:

- Its arguments are validated as the target's `ask` first, strictly (a field the ask does not declare
  is refused too): invalid ones ask nobody — no pause, no send —, the model reads a tool error and
  may try again, and the call counts against the target's `maxVisits`. Only the validated ask reaches
  the channel.

- The call is asked at the loop's approval step, before the move's other tools run — one pause per
  call, keyed by the call's step key, the calls of one move one after another (as approvals are).
  Nothing runs before the ask, so the loop's re-entry on resume repeats nothing and the channel is
  never asked twice.
- `result.pending[i]`: `kind: PauseKind.ExternalTask`, `step` the asking agent, `channel` the target,
  `ask` the masked question; the record's `kind` is `PauseKind.ExternalTask` and its `component` the
  role (`kind: ComponentKind.ExternalTask`, stored as `"external-task"`).
- The answer — a `decision` validated as the target's `answer` DTO, a reply its interpreter read into
  it, or the channel's `decided(answer)` — is the **call's result**: it goes through the tool-result
  path (the answer DTO's `sensitive` fields masked for the model, `maxResultSize`, `onToolStart` /
  `onToolEnd` once, after the answer, `result.toolCalls` with `step.component.kind` `external-task`, its
  `output` the answer). Tool interceptors do not apply: the call runs no tool.
- Every guarantee of a question step holds: one answer wins, another instance resumes it, a cancel
  withdraws it, tenant and owner checks, an interpreter that does not understand keeps it pending.
- The target's `maxVisits` bounds how many of its calls one visit of the agent asks: the next one fails
  the step with `LimitError.Visits` before it is asked. The budgets and the holder's fence
  are checked before every ask (a budget another execution exhausted meanwhile asks nobody).
- A `send` that throws, or a `decided(…)` that is not an `AnswerDto`, fails the agent's step
  (`StepError.Agent`, the cause kept). A tool approval in `tools` is
  `[channel.approval-role-as-tool]`. An agent loop with no pause seam reads a tool error.
- Tests: `callTool(SpendingLimitExternalTask, { item, priceUsd })`, typed by the target's ask;
  `agboss describe` prints `asked at <agent>'s tool loop (<workflow>)`.

## Who may answer

`@ToolApproval({ …, respondent })` and `@ExternalTask({ …, respondent })` require it (no default): a forgotten value must not let a customer
approve their own refund. One meaning per name (#934): **`respondent` is who _may_ answer**
(`PauseRespondent`), **`actor` is who _did_** — the person, a string, in `app.resume`'s options, on a
pause's answer and in the audit trail. A target names its `respondent`; 0.1.0's `PauseAnswerer.ThreadOwner` / `.Channel`
are `PauseRespondent.Owner` / `.Delegate` (#1307).

| `respondent`               | `resume` takes                                                          | Its `pauseId`                       |
| -------------------------- | ----------------------------------------------------------------------- | ----------------------------------- |
| `PauseRespondent.Owner`    | the thread's `ownerId` (another → `ExecutionError.ThreadOwnerMismatch`) | listed in `result.pending`          |
| `PauseRespondent.Delegate` | `actor: { id: "manager-17" }` — non-empty                               | only in the channel's `ask.pauseId` |

The channel's side authenticates who answers a `Channel` pause (Slack, a ticket system, an admin
panel already knows the manager); the framework adds no permission model of its own — it checks that
`actor` is given and records it on the pause and in `onExecutionResume` (`event.actor?.id`).
**`pauseId` is the right to answer**: a cryptographically random 128-bit token made once per pause,
before the first `send` — a retried `send` gets the same one, so it is safe as the idempotency key
towards Slack, mail or a ticket system — and `result.pending` and `onExecutionPause` leave it out of a
`Channel` pause, so the token never leaves the channel's server side. A `ThreadOwner` pause answered
with `actor`, or a `Channel` pause with `ownerId` (or without `actor`), is
`PauseError.PermissionDenied` (`pause.permission-denied`); the pause keeps waiting. A concrete `@Channel` a tool
names as is is answered by the thread's owner. The resumed pass runs as the
thread's owner (`executionContext.ownerId`), whoever answered.

## A pause's life

Every pause is a record of the application's `PausedExecutionRepository`
([App → infrastructure](App); the application's `@DatabaseStorage` driver creates it), keyed
by the waiting step's idempotency key, so a step re-entered — after a sibling's answer, or a retry
after a crash — finds the same `pauseId`:

| `PauseStatus` | Means                                                                                                                                                                   |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Pending`     | waiting; `isSent` once its channel's `send` returned                                                                                                                    |
| `Resolved`    | a resume recorded its decision (atomically, from `Pending` only); the holder takes it                                                                                   |
| `Taken`       | its step took the decision and went on — or its channel decided at once                                                                                                 |
| `Cancelled`   | closed with no answer: a sibling branch failed, its launch's quorum was decided, the thread was cancelled, the tree ended, or the deadline passed with nobody answering |

**Every time a pause shows is a `Date`** (#1307): `result.pending[]`, `app.listPauses` (`askedAt`, `expiresAt`,
`closedAt`, `trail[].at`), every channel and listener event (`closedAt`, `at`, `expiresAt`, `previousExpiresAt`),
`result.record.pauses`, `PauseError.Closed.closedAt`, `StepError.PauseExpired.expiresAt` and
`LimitError.Deadline.deadlineAt`. Print one with `date.toISOString()`; an error's `details` and the A2A wire carry the
ISO 8601 text. **Compare two of them with `a.getTime() === b.getTime()` (or `<`), never with `===` or `!==`**: those
compare the objects, so two `Date`s of one instant are "different" and a check such as "is this still the deadline I
read" is always false.

An answer to anything but `Pending` → `PauseError.Closed` (`pause.closed`: `pauseId`, `tenantId`,
`reason: PauseClosedReason` — `answered`, `expired`, `cancelled`, `withdrawn`, `tree-ended`,
`reassigned` —, `closedAt?: Date` (an ISO 8601 text in the error's `details`); its message names the pause by its `pauseKey`, never its id), checked
before a reply's interpreter is called: a double click, a late answer to a withdrawn question. An
answer that was recorded and then closed not taken is refused `answered`. `NotPausedError` stays for
the thread-level paths only. Over [A2A](A2A) the same refusal is `-32004` with `a2a.pause-closed`. Each record also says how it was resolved (`PauseResolution`), with
its answer (`answer: PauseAnswer` — the decision, who answered, what reading a reply cost) and when
(`askedAt`, `resolvedAt`, on the application's `Clock`):

| `PauseResolution` | How                                                                                                                                                       | Status               |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `Decided`         | its channel answered `ChannelOutcome.decided(…)` — the call never paused                                                                                  | `Taken`              |
| `Replied`         | `awaitReply()`, then `app.resume` (a `decision` or a `reply`)                                                                                             | `Resolved` → `Taken` |
| `Withdrawn`       | a sibling branch failed, or its launch's quorum was decided, before an answer                                                                             | `Cancelled`          |
| `Cancelled`       | `app.cancel` before an answer                                                                                                                             | `Cancelled`          |
| `TreeEnded`       | its tree finished or failed before an answer                                                                                                              | `Cancelled`          |
| `Expired`         | its deadline passed and the channel did not decide (`PauseExpiration.fail()`, or no handler), or a run's deadline bound it                                | `Cancelled`          |
| `DecidedOnExpiry` | its deadline passed and the channel decided (`PauseExpiration.decide(…)`) — [A deadline for the answer](#a-deadline-for-the-answer-941)                   | `Resolved` → `Taken` |
| `Reassigned`      | the pause was moved to another addressee (`app.reassignPause`, [Reassigning a pause](#reassigning-a-pause-to-someone-else-946)); its replacement waits on | `Cancelled`          |

What a caller of `app.resume` is told for a pause that is closed is the same list as `PauseClosedReason`:
`answered`, `expired`, `cancelled`, `withdrawn`, `tree-ended`, `reassigned` — a pause whose deadline
passed is `expired` from that moment, before the expiry look has moved its tree. A pause is **told to the channel and the listeners** under those names too
([Telling the channel and the listeners](#telling-the-channel-and-the-listeners-940)).

**Retention** (#267 S107): a resolved record (`Taken`, `Cancelled`) is kept
`@Application({ retention: { pauseRecords } })` after it was resolved — default `hours(24)` — and then
removed by the [recovery sweep](Several-instances#recovery) (every 30 s, on the `Clock`) through
`PausedExecutionRepository.deleteByResolvedAtBefore(cutoff)`. Within the window a late answer gets
`PauseError.Closed`; after it the id is unknown — `PauseError.UnknownPause`. A `Pending` pause (and a
`Resolved` one no pass took yet) is never removed, however old. When the tree ends — finished,
failed or cancelled — its stored paused run is removed (only that run's, never a later run of the
thread) and every pause it still has is closed: a waiting one `Cancelled` (`PauseResolution.Cancelled`,
after an `app.cancel`) or `TreeEnded`; a `Resolved` one — an answer no step consumed, a cancel won
over it — closed _not taken_: its answer and who gave it are kept and the answer log says so. A step
marks its answer `Taken` the moment it consumes it, before it acts, so an answer whose tool ran stays
`Taken` whatever fails after, and a pass that is stopped takes nothing. The sweep removes closed
records after the retention like any other, writing a missing log entry first (#939, #910); before,
a cancelled pass left its `Resolved` pause and paused run forever. `app.cancel` of a resting tree
marks the tree unwinding and moves its root's record off `paused` first, then removes the paused run
and closes the pauses (#1132): an instance that dies between two of these leaves a `running` root the
recovery sweep ends, or a tree a second `app.cancel` ends (it answers `true`), never a pause open
under a run that is gone.

## Who answered: `result.record.pauses`

`{ includeRecord: true }` on `execute` / `resume` returns the execution record
([Observability → the execution record](Observability)); its `pauses` are the audit trail — every
resolved pause of the tree, in the order they were asked:

| Field                   | What it is                                                                                                                                                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pauseId`               | its id — `undefined` for a `PauseRespondent.Delegate` pause (only its channel has it)                                                                                                                            |
| `executionId`           | the execution it waited in: the root's, or a child's (#267 S124)                                                                                                                                                 |
| `step`                  | the waiting step: agent (its `ComponentRecord`), node, visit, copy, item, tool call, the loop's `toolLoopIteration` and `validationAttempts` (`StepRecord`, #268)                                                |
| `target`, `respondent`  | the channel asked and who may answer                                                                                                                                                                             |
| `actor`                 | who answered — the person: the `ownerId` / `actor` of `app.resume`; `undefined` when decided at once, withdrawn or cancelled (0.1.0's `responder` alias is gone, #1307d)                                         |
| `resolution`            | `PauseResolution`                                                                                                                                                                                                |
| `askedAt`, `resolvedAt` | `Date`, the application's `Clock`                                                                                                                                                                                 |
| `decision`              | what was decided, masked by the application's PII policies; `undefined` when withdrawn or cancelled                                                                                                              |
| `asked`                 | what was asked, masked (#688): an approval's call as the agent made it — its tool and own arguments, before any correction a reply made — or a question's ask; beside `decision` it makes every change auditable |

The list is the permanent history: each entry is written when its pause is resolved — answered,
decided at once, withdrawn or cancelled — into the execution records
(`ExecutionRecordRepository.savePauseAnswer(tenantId, rootExecutionId, answer)`, once per pause of a
tree — by tenant, `rootExecutionId` and step key, #676: a step key names no tree, so another tree's
pause under the same key keeps its own answer), and
read back with `findPauseAnswersByTenantIdAndRootExecutionId`. The pause records are operational
state and are never read for it: the retention above removes a pause record, never its entry, so an
execution paused for days still lists every pause it was asked.

**Each child's own pauses** (#267 S124 c): a child execution's record — in `result.children` and
`result.record.children` alike ([Workflow as a step](Workflow-as-a-step)) — lists the pauses its own
steps asked as `ChildExecutionRecord.pauses` (the entries whose `executionId` is the child's, a
grandchild's in its own record), masked like the execution record; the root's `record.pauses` keeps
the whole tree's. A per-item launch whose children each pause gives each child's record its own
entry (its `step.itemIndex` the child's item).

**A sibling branch's failure drops paused siblings** (#273 S21): a branch that fails cancels its launch, and its paused
siblings' pauses are withdrawn — the tree goes on to the join (its `.onError(…)`, else the
execution fails with the branch's error) instead of waiting for answers nobody needs. The join
runs in the pass that takes the withdrawal, and it still gets the error object the branch threw:
`.onError(E, …)` matches by class and cause chain as always — `.onError(PaymentDeclinedError,
…)` and `.onError(StepError, …)` both take an agent that failed with a domain error, and
without a handler the execution rejects with that same `StepError.Agent`. A channel whose `send`
throws (not cancelled) fails the asking agent's step: `StepError.Agent`, the channel's error as its
`cause` — never a tool error the model reads. A join's
`deadline` counts elapsed time on the application's `Clock`, pauses included ([Parallel](Parallel)).

**A pause inside a child is its branch's** (#337): a pause records the launch branches it waits
under — its own step and every step that launched one of its executions — so a sibling branch's failure
withdraws a sibling **child's** pause under `.forEachItem(toWorkflow(…), …)` too, at any depth, and the
execution fails (or takes its `.onError(…)`) in the same call instead of resting paused.

**A decided quorum drops its waiting branches** (#337, [Parallel → Quorums](Parallel#pause-resume-recovery)):
once a `.joinQuorum(…)` / `.joinQuorumGroups(…)` is decided — `max` counted, a group won, the
deadline passed, it can no longer be reached, or it is found decided when a resume or a recovery
rebuilds it — every pending pause of the launch's unfinished branches is withdrawn
(`PauseResolution.Withdrawn`): the join runs in the same call, `result.pending` is empty and a late
answer gets `PauseError.Closed` (`reason: withdrawn`). A deadline that passes while the tree rests (every branch waiting,
nothing running) withdraws nothing until the tree moves again: the next pass — a resume, a recovery
— finds the quorum decided, cancels the unfinished branches and withdraws their pauses then.

## Telling the channel and the listeners (#940)

A pause that closes is told to the channel that asked and to the application's listeners —
**at least once**, also when the instance that closed it dies a moment later. A channel that posted
a question somewhere — buttons in Slack, a link in a mail — takes it back, or marks it answered by
whom, from `onPauseClosed(event)`; a back office or a ticket system follows every pause through a
`@ChannelListener`. Both are optional: a channel that overrides no hook has no mailbox, and a pause
costs it nothing. (#942: `onPauseTimeoutChanged` and `onPauseExpiring` are told the same way — a channel that
overrides any of the four notices has a mailbox.)

<!-- snippet-context
import { inline, Injectable, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { Text } from "@agboss/core/dto";
@Injectable()
export class SlackClient {
  postApproval(_replyKey: string, _text: string): Promise<void> {
    return Promise.resolve();
  }
  closeApproval(_replyKey: string, _text: string): Promise<void> {
    return Promise.resolve();
  }
}
export class RefundRequest {
  @Text() orderId!: string;
}
// @snippet
import { Agent, Application, Tool, Workflow, WorkflowFinish, WorkflowStart, onStart } from "@agboss/core";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "@agboss/core/dto";
@Tool({ name: "refund-tool", description: "Refunds an order", effect: "at-least-once", reason: "a repeated refund after a takeover is accepted in this sketch", input: RefundRequest, output: RefundRequest, approval: RefundToolApproval })
export class RefundTool {
  execute(input: RefundRequest): Promise<RefundRequest> {
    return Promise.resolve(input);
  }
}
@Agent({ name: "refund-agent", description: "Refunds", prompt: inline("Refund."), model: "moonshotai/kimi-k2.6", tools: [RefundTool] })
export class RefundAgent {}
@WorkflowStart({ name: "refund-workflow-start", description: "A request", input: WorkflowStartTextDto })
export class RefundWorkflowStart {}
@WorkflowFinish({ name: "refund-workflow-finish", description: "The answer", output: WorkflowFinishTextDto })
export class RefundWorkflowFinish {}
@Workflow({
  name: "refund-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(RefundWorkflowStart).toAgent(RefundAgent).toFinish(RefundWorkflowFinish)],
  providers: [SlackClient],
})
export class RefundWorkflow {}
@Application({
  name: "refund-application",
  version: "1.0.0",
  workflows: [RefundWorkflow],
  providers: [SlackRefundApprovalChannel],
})
export class RefundApplication {}
-->

```ts
import { Channel, ChannelOutcome, ExecutionContext, PauseRespondent, PauseClosedReason, type ChannelAsk, type ChannelPauseClosedEvent, ExternalTask, ToolApproval } from "@agboss/core";
import { hours } from "@agboss/core/units";

@ToolApproval({
  name: "refund-tool-approval",
  description: "Approves a refund",
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
})
export class RefundToolApproval {}

@Channel({
  name: "slack-refund-approval-channel",
  description: "Asks a manager in Slack",
  deps: [SlackClient, ExecutionContext],
  target: RefundToolApproval, ttl: hours(1),
})
export class SlackRefundApprovalChannel {
  constructor(
    private readonly slackClient: SlackClient,
    private readonly executionContext: ExecutionContext,
  ) {
  }

  async send(
    ask: ChannelAsk<RefundToolApproval>,
  ): Promise<ChannelOutcome<RefundToolApproval>> {
    const { orderId } = ask.input;
    const tenantId = this.executionContext.tenant.tenantId;
    await this.slackClient.postApproval(ask.pauseId, `Refund order ${orderId} (${tenantId})?`);
    return ChannelOutcome.awaitReply();
  }

  // at least once whenever a pause this channel sent closes; deduplicate by event.deliveryId
  async onPauseClosed(event: ChannelPauseClosedEvent<RefundToolApproval>): Promise<void> {
    const { orderId } = event.input;
    const why =
      event.reason === PauseClosedReason.Answered
        ? `answered by ${event.actor?.id ?? "someone"}`
        : event.reason;
    await this.slackClient.closeApproval(event.pauseId, `Refund of order ${orderId}: ${why}`);
  }
}
```

- **What a channel gets** — `ChannelPauseClosedEvent<Role>`: the `pauseId` and `value` as `send` got
  them, `reason: PauseClosedReason` (`Answered`, `Expired`, `Cancelled`, `Withdrawn`, `TreeEnded`),
  `closedAt` (a `Date`; print one with `.toISOString()`), and for an answer `actor` (the resume's `actor`, or the thread's owner) and the
  `answer` (masked by the PII policies), and `deliveryId`. The channel hears an answer **given
  elsewhere** too — a manager approves in the back office, the Slack message loses its buttons — and
  its own. `onPauseAnswerNotTaken(event)` is told, after the `closed`, when a recorded answer is never
  applied because its run ended first (`Cancelled` / `TreeEnded`, with the answer).
- **Written with the change, delivered by any instance** — the notice goes into the same store
  transaction as the pause's change: no close without its notice, no notice without its close. Any
  instance claims it, so a crash between the close and the delivery, or between the delivery and its
  acknowledgement, still delivers it: the receiver may be told twice, under the same `deliveryId`,
  never zero times. **`deliveryId` is the idempotency key** of one notice to one receiver — the same on
  every redelivery, different for every other notice; deduplicating by it is the receiver's job. Per
  pause and receiver the order is kept: `opened` before `closed`, `closed` before `answerNotTaken`.
- **Where it runs** — in the pause's execution frame (its `ExecutionContext`: tenant, the project's
  fields, the thread's owner, the waiting step), under its tool's `timeout` (a question's, a
  listener's: 30 s) on the application's `Clock`: `executionContext.signal` aborts at the timeout and
  the call is cut off. A run, a resume and a cancel never wait for a receiver.
- **Retried, then set aside** — a hook that throws or runs past its timeout is retried after 1 s, 2 s,
  4 s … (at most 5 min) and logged each time (`pause.notice-failed`, `LogLevel.Warn`: the receiver, the
  pause's `pauseKey` and a fixed problem code — never the error's text); once the first undelivered
  notice is older than `retention.pauseRecords` the mailbox is set aside — `pause.notice-dead`
  (`LogLevel.Error`), counted — and the other pauses' notices go on flowing. There is no API to
  deliver a set-aside notice again: retries and queueing are the receiver's.
- **Never for a pause its channel decided at once** (`ChannelOutcome.decided`) or never sent (its
  `send` threw). A pause opened before a listener was added has no `opened` for it (its mailbox did not
  exist); a receiver a deploy removed has its mailboxes set aside by the recovery sweep after the
  retention (`pause.notice-recipient-unknown`, once per mailbox) and its pauses removed with theirs.
- Tests: `mockService(SlackRefundApprovalChannel).onPauseClosed` records the calls; a contract that
  resolves to a mocked implementation (a target, any `extends`) gets the mock too.

### `@ChannelListener`: every pause of the application

<!-- snippet-context
import { Injectable } from "@agboss/core";
@Injectable()
export class BackOfficeApi {
  track(_pauseKey: string, _channel: string, _ask: unknown): Promise<void> {
    return Promise.resolve();
  }
  settle(_pauseKey: string, _reason: string, _by: string | undefined, _answer: unknown): Promise<void> {
    return Promise.resolve();
  }
}
-->

```ts
import { ChannelListener, type ChannelListenerClosedEvent, type ChannelListenerHandler, type ChannelListenerOpenedEvent } from "@agboss/core";

@ChannelListener({ name: "back-office-pause-listener", deps: [BackOfficeApi] })
export class BackOfficePauseListener implements ChannelListenerHandler {
  constructor(private readonly backOffice: BackOfficeApi) {}

  async onPauseOpened(event: ChannelListenerOpenedEvent): Promise<void> {
    await this.backOffice.track(event.pauseKey, event.channel ?? "", event.input);
  }

  async onPauseClosed(event: ChannelListenerClosedEvent): Promise<void> {
    await this.backOffice.settle(event.pauseKey, event.reason, event.actor?.id, event.answer);
  }
}
```

List it in `@Application({ providers })`: the container creates it at start (its `onInit` /
`onStart` run with the application's), one instance for every workflow. It hears `onPauseOpened`
(its channel was asked) and `onPauseClosed` of **every** pause — also those of child workflows
(`executionId` is the child's) — and, with the optional `onPauseAnswerNotTaken`, the answers never
applied. An event carries the safe context — `pauseKey`, `tenantId`, `rootExecutionId`,
`executionId`, `threadId`, `workflow`, `step`, `kind`, `channel`, `respondent`, the masked `ask`,
`askedAt`, `expiresAt` (`Date`s) — and `deliveryId`. Assembly rules: `[name.not-kebab-case]`,
`[channel-listener.duplicate-name]`, `[channel-listener.missing-handler]`, `[channel-listener.unknown-hook]`;
`agboss describe` lists the listeners.

- **A correlation key, never the right to answer** — a `PauseRespondent.Delegate` pause's id is the
  right to answer it (#267), so a listener gets `pauseKey` (`pauseKeyOf(tenantId, pauseId)`, one-way)
  and no `pauseId`; the id of a `PauseRespondent.Owner` pause is no secret (the owner check
  guards it) and is always there. `@ChannelListener({ includePauseIds: true })` declares a **trusted
  component**: its events carry the raw id of channel pauses, so it holds the right to answer every
  channel pause of the application (`app.resume` still needs `actor`).

## Expiry in parallel launches (#945)

A pause asked in a **quorum** branch is bound by the quorum's deadline (`PauseExpiryBound.Quorum`, the smaller of
it and the pause's own and the run's): at it the tree wakes by itself — no answer, no resume — and the quorum
decides. The branch ends `BranchStatus.Expired`: it did not vote, never fails the launch, whatever its
`skip()`; `StepError.QuorumNotReached.expired` names the branches that expired. In a plain `.join()` an expired
branch follows its `.onError(E, skip())`: a skipped one is dropped, else it fails the launch with the branch's
`StepError.PauseExpired` for `.onError(StepError.PauseExpired, …)` and withdraws the branches still waiting. The side
path reads the answers already settled — each branch output as an `optional(XDto)` input of its first step —
so it continues or escalates without asking anyone again. Each branch that had answered hears
`onPauseJoinFailed` (`ChannelPauseJoinFailedEvent`: `launch`, `errorCode`, `at`; a listener's
`ChannelListenerJoinFailedEvent`) once: "the parallel step this answer belongs to did not collect all its answers;
its error path is running" — neutral, the handler may still carry the work on. A channel that overrides it has a
mailbox like for the other notices.

A child workflow cannot be a quorum branch. The pause that the quorum's deadline binds is an agent's own (an approval or a question it asks in its tool loop) or
that of an external task in the launch ([Parallel](Parallel#external-tasks-in-a-launch-1306)).

## A deadline for the answer (#941)

Every pause has a deadline — an approval nobody answers should escalate, or go on with a default,
not wait forever. The deadline belongs to the pause target: `@ToolApproval({ timeout: hours(24) })`
and `@ExternalTask({ timeout: hours(24) })` require one (at least `seconds(1)`; a working duration
counts by the target's `calendar`, [below](#deadlines-in-working-time-944)); a channel may shorten
it with its own `@Channel({ timeout })`, never lengthen it. There are no per-step or per-tool
overrides (0.1.0's `.toExternalTask(Role, { expiresIn })` and `@Tool({ expiresIn })` are gone): a
different deadline is a different target, and a profile's `toolApprovals` / `externalTasks` shelf
changes the number without touching the code. `[limits.timeout-invalid]` for a value under
`seconds(1)` or no finite duration. The absolute deadline is fixed **when the pause is made** — a
deploy that changes `timeout` never moves an open pause — as the smaller of it and the run's
deadline (`app.execute(…, { deadline })`, a mesh caller's remaining time): a tie goes to the run.
`result.pending[].expiresAt` (a `Date`) and the `onExecutionPause` event carry it; `agboss describe` prints each
target's `timeout`.

**A worked example: ask the manager for a day, then the director.** The tool approval has a deadline;
the flow's `.onError(StepError.PauseExpired, …)` is the escalation — a question step on a side path.

```ts file=desk-flow.ts
import { Action, Application, Channel, ChannelOutcome, Injectable, PauseRespondent, StepError, Workflow, WorkflowFinish, WorkflowStart, onStart, toExternalTask, type ActionHandler, type ChannelAsk, type InputOf, type OutputOf, toAction, toFinish, ExternalTask, ToolApproval, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { Bool, Text } from "@agboss/core/dto";
import { hours } from "@agboss/core/units";
import { seconds } from "@agboss/core/units";

// the chat the channels talk to: yours is a Slack or Teams client
@Injectable()
export class DeskChat {
  ask(_to: string, _pauseId: string, _text: string): Promise<void> {
    return Promise.resolve();
  }
}

export class DeskOrderDto {
  @Text({ prompt: "the order" })
  orderId!: string;
}

export class DeskDecisionDto {
  @Bool({ prompt: "whether the refund goes on" })
  approved!: boolean;
}

export class DeskDoneDto {
  @Text()
  status!: string;
}

// who is asked first, and for how long: the deadline belongs to the target
@ExternalTask({
  name: "desk-manager-external-task",
  description: "Asks the manager to approve a refund",
  input: DeskOrderDto,
  output: DeskDecisionDto,
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
})
export class DeskManagerExternalTask {}

@Channel({
  name: "desk-manager-channel",
  description: "Asks the manager in the chat",
  deps: [DeskChat],
  target: DeskManagerExternalTask, ttl: hours(1),
})
export class DeskManagerChannel {
  constructor(private readonly chat: DeskChat) {
  }

  async send(ask: ChannelAsk<DeskManagerExternalTask>): Promise<ChannelOutcome<DeskManagerExternalTask>> {
    await this.chat.ask("manager", ask.pauseId, `Refund order ${ask.input.orderId}?`);
    return ChannelOutcome.awaitReply();
  }
}

@ExternalTask({
  name: "desk-director-external-task",
  description: "Asks the director when the manager did not answer",
  input: DeskOrderDto,
  output: DeskDecisionDto,
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
})
export class DeskDirectorExternalTask {}

@Channel({
  name: "desk-director-channel",
  description: "Asks the director in the chat",
  deps: [DeskChat],
  target: DeskDirectorExternalTask, ttl: hours(1),
})
export class DeskDirectorChannel {
  constructor(private readonly chat: DeskChat) {
  }

  async send(ask: ChannelAsk<DeskDirectorExternalTask>): Promise<ChannelOutcome<DeskDirectorExternalTask>> {
    await this.chat.ask("director", ask.pauseId, `The manager did not answer: refund ${ask.input.orderId}?`);
    return ChannelOutcome.awaitReply();
  }
}

@WorkflowStart({ name: "desk-workflow-start", description: "A refund request", input: DeskOrderDto })
export class DeskWorkflowStart {}

@WorkflowFinish({ name: "desk-workflow-finish", description: "The outcome", output: DeskDoneDto })
export class DeskWorkflowFinish {}

@Action({
  timeout: seconds(30),
  name: "record-desk-action",
  description: "Records the manager's decision",
  effect: "at-least-once", reason: "recording the same decision twice leaves one record",
  input: { order: DeskOrderDto, decision: DeskDecisionDto },
  output: DeskDoneDto,
})
export class RecordDeskAction implements ActionHandler<RecordDeskAction> {
  execute({ order, decision }: InputOf<RecordDeskAction>): Promise<OutputOf<RecordDeskAction>> {
    return Promise.resolve({
      status: `${order.orderId}: ${decision.approved ? "refunded" : "refused"}`,
    });
  }
}

@Action({
  timeout: seconds(30),
  name: "record-escalated-desk-action",
  description: "Records the director's decision",
  effect: "at-least-once", reason: "recording the same decision twice leaves one record",
  input: { order: DeskOrderDto, decision: DeskDecisionDto },
  output: DeskDoneDto,
})
export class RecordEscalatedDeskAction implements ActionHandler<RecordEscalatedDeskAction> {
  execute({
    order,
    decision,
  }: InputOf<RecordEscalatedDeskAction>): Promise<OutputOf<RecordEscalatedDeskAction>> {
    return Promise.resolve({
      status: `${order.orderId}: the director ${decision.approved ? "refunded" : "refused"}`,
    });
  }
}

@Workflow({
  name: "desk-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(DeskWorkflowStart)
      .toExternalTask(DeskManagerExternalTask)
      .onError(
        StepError.PauseExpired,
        toExternalTask(DeskDirectorExternalTask)
          .toAction(RecordEscalatedDeskAction)
          .toFinish(DeskWorkflowFinish),
      )
      .toAction(RecordDeskAction)
      .toFinish(DeskWorkflowFinish),
  ],
  providers: [DeskChat],
})
export class DeskWorkflow {}

@Application({
  name: "desk-application",
  version: "1.0.0",
  workflows: [DeskWorkflow],
  channels: [DeskManagerChannel, DeskDirectorChannel],
})
export class DeskApplication {}
```

After 24 hours the manager's pause closes `expired`, the step fails with `StepError.PauseExpired`, the side
path asks the director (a pause of its own, with its own 24 hours) and its answer goes on to its own
action. A question with no `.onError` for it fails the run with `StepError.PauseExpired`.

**A default answer instead of a failure.** The target that decides what "nobody answered" means
implements `PauseExpiryHandler` — an `onExpired(ctx)` on the target class, not on its channel:

```ts no-check: a variant of the first example's target, which is defined in the page's hidden desk-flow file
import { ExternalTask, PauseExpiration, PauseRespondent, type ExpiredContext, type PauseExpiryHandler } from "@agboss/core";
import { hours } from "@agboss/core/units";
import { DeskDecisionDto, DeskOrderDto } from "./desk-flow.js";

// the manager's target again, now deciding what "nobody answered" means (use it instead of the first)
@ExternalTask({
  name: "desk-manager-external-task",
  description: "Asks the manager to approve a refund",
  input: DeskOrderDto,
  output: DeskDecisionDto,
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
})
export class DeskManagerExternalTask implements PauseExpiryHandler<DeskManagerExternalTask> {
  // once per expiry, in the pause's frame; it may only read — a crash may run it again
  onExpired(_ctx: ExpiredContext<DeskManagerExternalTask>): PauseExpiration<DeskManagerExternalTask> {
    // a refusal the target makes, recorded as its own; PauseExpiration.fail() is the default
    return PauseExpiration.decide({ approved: false });
  }
}
```

The step goes on with that answer as if the manager had answered, `actor` the
target's name in the audit trail (`PauseResolution.DecidedOnExpiry`); `decide` is typed by the target's
answer.

**The deadline is hard.** An answer at or after it is refused with `PauseError.Closed` (`reason:
expired`, `closedAt` the deadline) — before a reply's interpreter reads anything, and in the store's
own compare-and-set (`expires_at > at`), so an answer and the expiry racing at the deadline leave
exactly one winner, whatever the instances' clocks. Within seconds the tree moves.

**What an expiry means** is the target's call. A `@ToolApproval` or `@ExternalTask` (`implements PauseExpiryHandler<Target>`)
may answer `onExpired(ctx)` — `ctx` is an `ExpiredContext`: `input`, `expiresAt`, `firstAskedAt`, `maxExpiresAt` (the
latest instant the pause's stored `maxTotalTimeout` limit lets it wait until; absent: no such limit), `trail` — with:

- `PauseExpiration.fail()` (the default without the method): the step fails with `StepError.PauseExpired`
  (`step.pause-expired`: `step`, `stepKind`, `channel`, `kind`, `expiresAt: Date`; never the pause's id) —
  `.onError(StepError.PauseExpired, …)` escalates, a question step's side path may ask the next person.
  Inside an agent an expired approval, or a question the agent asked as a tool, fails the whole
  **agent step**, its spend kept, and none of the move's calls ran;
- `PauseExpiration.decide(answer)`: the step goes on with that answer, validated like a resume's
  and recorded as answered **by the expiry**, no person (`PauseResolution.DecidedOnExpiry`, the log's
  `actor` none); `onExecutionResume` says `ResumeReason.Expired`. An
  approval decided `{ approved: true }` runs its tool with no person having looked — choose it
  knowing that; `{ approved: false, reason }` is read by the model as a refusal by the expiry.
- `PauseExpiration.reassign({ target?, assignees?, anyOrg?, timeout?, reason? })` (#1310): the pause goes on waiting, for
  other assignees or under another target, under a new deadline (`timeout` after now, else the target's `timeout`, never
  past the run's or a quorum's bound). The old pause closes `reassigned`, a new one (a new id, the
  old `trail` plus a `reassigned` entry, no reminder) is asked of the target's channel by the re-send
  look, and the tree rests paused again. A request that is not valid, or a deadline already past,
  expires the pause as `fail()`; a pause bound by the run's or a quorum's deadline is never
  reassigned. A reassignment names **no channel** (the expiry is domain policy; the target's one
  `@Channel`, or its `@ChannelSelector`, which reads the escalation in `ctx.trail`, carries it) and does
  **not** call the target's `permitReassign`: that hook authorizes an outside `actor` of
  `app.reassignPause`, an expiry has none, and `escalatesTo` already bounds the move.

The handler runs under the tree's lease in the pause's frame under the tool's `timeout`, **once per
expiry**: a crash before its decision was recorded may run it again, and one decision is recorded —
so it must only read. A throw, a timeout, a value that is no `PauseExpiration` or an invalid answer
makes the expiry `fail()` with an `PauseError.ExpiryHandlerFailed` (`pause.expiry-handler-failed`, `problem`: `handler-failed`
| `handler-timeout` | `answer-invalid`) as the cause; it is logged (`pause.expiry-handler-failed`,
never the error's message). An instance that stops (`app.close()`) while a handler waits records no
decision: another instance's look expires the pause.

**A run's deadline bounds every pause.** A pause the run's deadline bound fails the run with
`LimitError.Deadline` at the deadline — also while paused — and asks the channel nothing. A
mesh caller's remaining time bounds the receiver's pause; a child's pause the root's deadline.

**A cancel always beats an expiry.** `app.cancel` after the deadline cancels the run and closes the
pause `expired`; a cancel request found when the look takes the tree, or written while the handler
runs, or after its decision was recorded and before the run goes on, ends the tree as cancelled with no
decision applied and `app.cancel` returning `{ cancelled: true }` (#1073: every cancel writes its request
where the expiry reads it). Over [A2A](A2A) the task goes
`INPUT_REQUIRED` → `WORKING` → `FAILED` (`step.pause-expired`) or `COMPLETED`; a follow-up before
the look is `-32004 a2a.pause-closed` (`reason: expired`). How the instances do it:
[Several instances → Expiring a pause](Several-instances#expiring-a-pause-941).

## Changing a pause's deadline and reminding before it (#942, #1307)

**A reminder.** `@ToolApproval({ timeout: hours(24), remindBefore: hours(2) })` (or an `@ExternalTask`) makes the channel's
optional `onPauseExpiring(event)` and a `@ChannelListener`'s optional `onPauseExpiring` hear "expiring at
`event.expiresAt`" two hours before the deadline — **once per deadline**, whatever the number of
instances: the pause timers' reminder look writes the notice and clears the pause's `remindAt` in one
store transaction, so the instance that gets there first reminds and the rest find nothing to do. No
lease is taken and nothing of the run moves. `remindBefore` is a positive finite duration shorter than the
target's own `timeout` (`[pause.remind-before-invalid]`). The reminder time is fixed when the pause
is made — `expiresAt − remindBefore`, so a pause the run's deadline bound is reminded before **that**
deadline — and again by a timeout change. A `remindBefore` shorter than the pause timers' 5 s
tick can be skipped, since a tick may fall on none of its window (`[pause.remind-before-below-tick]`, a
warning; an error under `language: { warnings: error }`). The look pages through the due reminders with a
keyset cursor and hands each to the store without waiting, like the expiry look: another application's
due pauses on a shared store never hide yours.

```ts
import { Channel, ChannelOutcome, ChannelListener, type ChannelAsk, type ChannelPauseExpiringEvent, type ChannelListenerClosedEvent, type ChannelListenerExpiringEvent, type ChannelListenerHandler, type ChannelListenerOpenedEvent } from "@agboss/core";
import { hours } from "@agboss/core/units";
import { DeskChat, DeskManagerExternalTask } from "./desk-flow.js";

// the manager's channel, told two hours before the deadline of every pause (the target has
// `remindBefore: hours(2)`, see the first example)
@Channel({ name: "desk-manager-channel", description: "Asks the manager in the chat", deps: [DeskChat],
  target: DeskManagerExternalTask, ttl: hours(1),
})
export class DeskManagerChannel {
  constructor(private readonly chat: DeskChat) {
  }

  async send(ask: ChannelAsk<DeskManagerExternalTask>): Promise<ChannelOutcome<DeskManagerExternalTask>> {
    await this.chat.ask("manager", ask.pauseId, `Refund order ${ask.input.orderId}?`);
    return ChannelOutcome.awaitReply();
  }

  // once per deadline, whatever the number of instances; at least once, so a chat message
  // that is sent twice must be harmless — deduplicate by event.deliveryId
  async onPauseExpiring(event: ChannelPauseExpiringEvent<DeskManagerExternalTask>): Promise<void> {
    await this.chat.ask("manager", event.pauseId, `Order ${event.input.orderId}: answer by ${event.expiresAt.toISOString()}`);
  }
}

// a listener hears the reminder of every pause that has one — here a pager for the on-call
@ChannelListener({ name: "on-call-pause-listener", deps: [DeskChat] })
export class OnCallPauseListener implements ChannelListenerHandler {
  constructor(private readonly chat: DeskChat) {}

  onPauseOpened(_event: ChannelListenerOpenedEvent): Promise<void> {
    return Promise.resolve();
  }

  onPauseClosed(_event: ChannelListenerClosedEvent): Promise<void> {
    return Promise.resolve();
  }

  async onPauseExpiring(event: ChannelListenerExpiringEvent): Promise<void> {
    await this.chat.ask("on-call", event.pauseKey, `A ${event.channel} pause expires at ${event.expiresAt.toISOString()}`);
  }
}
```

**A timeout change.** `await app.setPauseTimeout({ pauseId, timeout: hours(24), reason: "customer escalated" }, { actor })` — the
`ownerId` for a thread owner's pause: whoever may answer may change it; the options are
`PauseCallerOptions`, the caller fields of `resume`'s and none of a run's — moves an open pause's deadline
to `now + timeout`, **later or earlier**, and returns `PauseTimeoutChangeResult { expiresAt?, previousExpiresAt? }`
(`Date`s). `timeout: Timeout.None` takes the deadline away (`expiresAt` is then absent, and so is the reminder), a
timeout on a pause that has none sets one. The target's `permitTimeoutChange(ctx)` — `ctx` has the `actor`, the `timeout`
as asked, `currentExpiresAt`, the `reason`, the `input` and the `trail` — is asked first and **only `true` permits**:
`false`, a throw, a rejection, any other value and a target that cannot be resolved are `PauseError.PermissionDenied`, and
the pause stays as it was. The channel's optional `onPauseTimeoutChanged(event)` and a listener's `onPauseTimeoutChanged`
hear "moved to `event.expiresAt`" (`previousExpiresAt` too; each absent when there is none; `actor` and the masked `reason` when the call gave them), and the reminder is made
again before the new deadline — none when it would not be after now. The `reason` (PII-masked) and the actor go to the
pause's chain of custody as a `timeout-changed` entry. It is refused:

- a `timeout` that is no duration of at least `seconds(1)` — `PauseError.InvalidTimeout`;
- a pause that is closed, or already past its deadline — `PauseError.Closed` (`reason: expired`);
- a deadline past the one the pause was made under — its run's (or a quorum's): exactly that deadline is
  allowed, and a pause set to it expires there as the run's own, as one made with it does —, or past the pause's
  `escalationLimits` (`maxTotalTimeout`, counted from the first asking; `maxExtensions`, every change counts, a
  reassignment with a `timeout` too) — `PauseError.EscalationLimitExceeded`; `Timeout.None` is past any of them
  (the limits are the pause's own, stored when it opened: see "The limits a pause carries" below);
- a pause whose target guards its answers (`permitAnswer`) but declares no `permitTimeoutChange`, when the change is not a
  longer deadline (an earlier one, one where there was none, or `Timeout.None`) — `PauseError.PermissionDenied`: a shorter
  deadline would make the target's `onExpired` decide, perhaps `PauseExpiration.decide({ approved: true })`, without
  `permitAnswer` ever being asked. A longer deadline is allowed; declare `permitTimeoutChange` to allow the rest. The same
  holds for `reassignPause`: a target with `permitAnswer` and no `permitReassign` refuses it (it changes who answers and
  may shorten the wait);
- a pause whose first `send` has not returned — `PauseError.UpdateContended`: the channel would hear of the change before it
  heard of the pause; trying again once it returned is safe;
- another tenant's pause or an unknown id — `PauseError.UnknownPause`;
- eight lost races in a row against other changes of the same pause — `PauseError.UpdateContended`
  (`pause.update-contended`; nothing changed, trying again is safe).

```ts
import { hours } from "@agboss/core/units";
import type { App, PauseTimeoutChangeResult } from "@agboss/core";

declare const app: App;
declare const pauseId: string; // the id the channel was sent

// the manager asks for one more day; the credential of a `Delegate` target is `actor`
const changed: PauseTimeoutChangeResult = await app.setPauseTimeout(
  { pauseId, timeout: hours(24) },
  { tenantId: "acme", actor: { id: "manager-17" } },
);
console.log(changed.expiresAt, changed.previousExpiresAt);
```

The store applies the change atomically: its compare-and-set applies it only while the pause is open, over
the deadline the caller read (`PauseTimeoutChange.previousExpiresAt`, absent for none) and to a deadline after the moment of the
write or to none. So exactly one of a change and an expiry at one tick wins, and of two changes at once from one read one wins and the
other re-reads and applies its own deadline over the new one — "timeout-changed" is told once by the writer
that won, and `previousExpiresAt` is the deadline that write replaced. A store of your own does the same in its
`changeTimeoutByTenantIdAndPauseId` (the contract suite has the cases). A changed pause answered on any
instance, an expiry look on any instance, all read the new deadline from the record.

### Reassigning a pause to someone else (#946)

The approver is on leave: the request must go to a deputy, and the agent or the step must not run again.
`await app.reassignPause({ pauseId, assignees: ["deputy-3"] }, { actor })` (`target` and `channel` take the class or its
component name, #1624) — the `ownerId` for a thread
owner's pause: whoever may answer may reassign; `PauseCallerOptions`, as `setPauseTimeout` — moves the open pause
to other assignees, on the same channel unless `target` or `channel` names another, and returns `PauseReassignment { pauseKey }`, the new pause's key.
The channel routes on `assignees` (a Slack user, a group, an address, a queue): no
change of the injection (`[di.ambiguous-implementation]` stays: a channel
and its addressee are one thing), and no new deadline — the replacement keeps the deadline, its source and
its reminder; change its timeout separately ("A timeout change" above).

What the channel hears, in no fixed order:

- **`send` again** — with a **new `pauseId`**, `ChannelAsk.assignees` (the `assignees` of the call) and
  `ChannelAsk.replaces: { pauseId }`, the old message's id. A first send carries neither field. A `send`
  that returns `ChannelOutcome.decided(…)` answers the replacement at once, through the normal answer path
  (the decision validated, recorded by the store's compare-and-set, the tree moved): the answer is the
  **channel's own** — `actor` is the channel's name for a channel's pause and a thread owner's alike, never the
  owner who only reassigned it — applied once, a re-send after a crash finds it answered; a hand-over or a
  run that ended after the decision is the run's own outcome, not a failed send.
- **`onPauseClosed`** (if the channel overrides it) for the **old** message with `reason: reassigned`
  (`PauseClosedReason.Reassigned`), at least once like every notice (the same `deliveryId` on a redelivery).

The channel decides the order: it may take the buttons off the old message from `send` (it has the old id in
`replaces`) and treat the later `onPauseClosed(reassigned)` as a no-op, or the reverse. A `@ChannelListener`
hears the old pause `closed` (`reason: reassigned`) and the replacement `opened`.

What the old id does: `app.resume` with it is `PauseError.Closed` (`reason: reassigned`, `closedAt` the time
of the reassignment); the record is `Cancelled` / `PauseResolution.Reassigned` with `reassignedTo`. The
deputy's answer, with the new id, goes on: the agent's model is not called again, its loop's state and spend
are the ones it slept with, and `result.pending` lists the live pause. A quorum's or a group's branches are
several pauses: a reassignment acts on one pause, the others are unchanged.

**The new id is a capability.** It goes only to the channel (`send`'s `ChannelAsk.pauseId`) and to a
`@ChannelListener({ includePauseIds })`; never to the caller (the call returns the key), a log, or a listener
without `includePauseIds`.

It is refused:

- a pause that is closed — `PauseError.Closed` with the reason of its close — or whose deadline is at or before
  the write (`reason: expired`, also when the look has not expired it yet);
- an `assignee` that is no key's text (#589: non-empty, no control or invisible characters, NFC) —
  `ValidationError.DtoInvalid` (`dto: "ReassignPauseRequest"`);
- another tenant's pause or an unknown id — `PauseError.UnknownPause`; a caller that may not answer it —
  `ExecutionError.ThreadOwnerMismatch` / `PauseError.PermissionDenied`;
- a pause its channel decided at once: it never waited, it is closed `answered`;
- a pause whose channel is still being asked for the first time (its step's `send` has not returned) —
  `PauseError.UpdateContended` (`pause.update-contended`; nothing changed, trying again once the send returned
  is safe): the step acts on what `send` returns, so a change written meanwhile is one it would never see;
- a change planned against a pause that changed before the write (another reassignment, a timeout change, its
  channel marked asked) — `PauseError.UpdateContended` too. A call that sets a `timeout` counts as an
  extension against `escalationLimits.maxExtensions` whether it changes the pause in place or moves it to
  another target or channel — `PauseError.EscalationLimitExceeded` past it.

```ts
import type { App, PauseReassignment } from "@agboss/core";

declare const app: App;
declare const pauseId: string; // the id the channel was sent

// the operator hands the approval to the deputy; the credential of a `Delegate` target is `actor`
const moved: PauseReassignment = await app.reassignPause(
  { pauseId, assignees: ["deputy-3"] },
  { tenantId: "acme", actor: { id: "operator-1" } },
);
console.log(moved.pauseKey); // the new pause's key: a correlation, it answers nothing
```

**The limits a pause carries.** A target's `escalationLimits` are read **once, when the pause opens**, and kept on
the pause record: `firstAskedAt`, `maxExpiresAt` (`maxTotalTimeout` counted from the first asking, by the target's
calendar) and `escalationLimits` (`maxExtensions`, `maxReassignments`). Every check — `setPauseTimeout`,
`reassignPause`, an expiry's `PauseExpiration.reassign`, the `maxExpiresAt` of `onExpired(ctx)` and the store's
atomic count — reads the record, never the application's present configuration, so a deploy that renames or removes
a target, or loosens or drops its limits, changes nothing for a pause already waiting (it is also why a target
that left the chain's history cannot drop out of it). A move to **another target** narrows them: each limit becomes
the smaller of the pause's own and the destination's, the destination's total wait counted from the first asking by
its calendar for the new assignees — a laxer target frees nothing; a change in place, or to another channel of the
same target, narrows nothing. A pause stored without these fields (not one this version wrote) is unreadable
(`StoreError.UnreadableRecord`): the limits are never guessed — so **before upgrading, answer, cancel or let expire
every pending pause**: the expiry, reminder and re-send scans stop at an unreadable row, and no pause behind it is
expired or reminded until it is gone. The store itself also refuses, in the write, a deadline past `maxExpiresAt` (or
none while a cap is set).

**Races.** One transaction of the store makes the old pause `Reassigned` and the replacement `Pending` (unsent,
the old deadline and question, the step key `<original>~r<n>` — a second reassignment is `~r2`, never
`~r1~r1`), and writes the old pause's `closed` notices: of two reassignments at once, or a reassignment and an
answer, exactly one wins, and the loser gets `PauseError.Closed` with the reason of the winner's close. A
store of your own does the same in `reassignByTenantIdAndPauseId` (the contract suite has the cases).

**A crash between the write and the new message.** After the transaction the call asks the channel in the
pause's frame and marks the replacement sent. An instance that dies there, or a channel that fails, leaves it
`Pending` and unsent: the pause timers of every instance look for such replacements 30 seconds after they
were made and send them again — `replaces` and `assignee` as the first time — so another instance sends it
within a minute and the step never runs again. `send` is at-least-once, as a step's re-entry after a crash
already is: deduplicate by the new `pauseId`; the compare-and-set of marking it sent keeps one `opened`. The
retention keeps a reassigned pause while its replacement is stored: the step's interrupt still names it.

## List and watch pauses

`app.listPauses({ tenantId | allTenants, status?, target?, channel?, assignee?, externalRef?, expiringBefore?, includePauseIds?, limit?, cursor? })`
is an operator's queue of pauses, `Page<ListedPause>` ([App](App#applistpauses-tenantid--alltenants-status-target-channel-assignee-externalref-expiringbefore-includepauseids-limit-cursor-943-1307)):
by default one tenant's `Pending` ones, by target (a class or its name), assignee, external reference and deadline,
100 a page, each pause exactly once across pages even while others open and close. A pause shows its `pauseKey`
and `tenantId` always and its `pauseId` only when `includePauseIds: true` is asked (default `false`: the id of
any pause is the right to answer it; the thread's owner reads his from `result.pending`); its `input` is masked by its workflow's policies; a
closed one carries `reason`, `closedAt` and who answered. "What expires in the next hour":
`app.listPauses({ tenantId, expiringBefore: new Date(Date.now() + 3600e3) })`. `pauseId` (#1520) narrows it to the pause
of that id: a channel transport whose button or comment carries only the id (a Telegram `callback_data` is 64 bytes) learns
the pause's tenant on a tenanted application with `app.listPauses({ allTenants: true, pauseId, includePauseIds: true })` — one
read on an index of the id, never `ValidationError.TenantRequired` — and then calls `app.resume` with that `tenantId`.
The listing is masked, `externalRef` included: a mask that finds a phone or an e-mail address in a message's id changes it,
so never compare it with an id of the vendor's. A channel transport package uses `findChannelPauses` (below).

The instance's meter counts them ([Metrics](Metrics)): `agboss.instance.pauses.opened`, `.closed` by
`reason`, `.timeout_changed`, `.reassigned`, `.answers_not_taken`, the histogram `.time_to_answer` (human answers only, in
seconds) and the cluster gauges `agboss.cluster.pauses.notices.waiting` / `.dead`. Each change is counted
once, by the instance that applied it; labels are the workflow, the target, the channel and the reason.

## Deadlines in working time (#944)

"Approve within 2 hours" often means 2 **working** hours: a request at 17:30 on a Thursday in Tel Aviv
is due at 10:30 on Sunday, not 19:30 the same evening; lunch and holidays do not count. A target's `timeout`,
`remindBefore` and `setPauseTimeout`'s `timeout` take working durations — `workingHours(n)`,
`workingMinutes(n)` from `@agboss/core/units`, a positive finite number (`RangeError` otherwise), at least
`seconds(1)` as a deadline — beside plain `hours(n)`. A **calendar** turns "now + N working time" into a
date; nothing else changes: the deadline is still one stored absolute instant, the expiry look, the
reminder look and the answer's compare-and-set read it from the record on every instance.

```ts no-check: a fragment of a @WorkingCalendar and an @ExternalTask — the whole application is in Configuration → workingCalendar
@WorkingCalendar({
  name: "support-working-calendar",
  week: {
    timeZone: "Asia/Jerusalem",
    days: [Weekday.Sunday, Weekday.Monday, Weekday.Tuesday, Weekday.Wednesday, Weekday.Thursday],
    hours: [{ from: "09:00", to: "18:00" }],
    breaks: [{ from: "13:00", to: "14:00" }],
    holidays: ["2026-04-22"],
  },
})
export class SupportCalendar {}

@ToolApproval({
  name: "refund-tool-approval",
  // …
  respondent: PauseRespondent.Delegate,
  timeout: workingHours(2),
  remindBefore: workingHours(1),
  calendar: SupportCalendar,
})
export class RefundToolApproval {}
```

**Where a calendar comes from.** A target's `calendar` (#1310a) names the calendar its working-time
`timeout` and `remindBefore` are counted by: a declarative `@WorkingCalendar({ week })` on an empty
class, or a `@WorkingCalendar` class that sees the tenant, the target and the assignees and may read
the application's own data (a holiday table, an HR directory) — listed in `@Application({ providers
})`, created by the application's container at start, one instance. There is no application-wide
default calendar: every target counting working time names its own. See [Configuration →
`workingCalendar`](Configuration#workingcalendar--the-calendar-of-working-time-deadlines-944). A
working duration on a target with no `calendar` is `[calendar.required-for-working-duration]`.

**Working days, and a schedule per assignee (#1310b).** `workDays(n)` counts **working days of the resolved
schedule**, not 24 hours: a working day is one local date of the grid's zone with working time — however long
its shifts — and a date with none (a weekend, a holiday) is skipped. A start in the middle of a shift counts
the rest of that date in proportion (from 13:00 of a 09:00–17:00 day, half a day is left), a fractional last
day advances `ceil(share × the date's working milliseconds)`, and a clock change makes a date shorter or
longer, never less of a day. `workHours(n)` / `workMin(n)` count real working time as before. A calendar
that is not a fixed grid implements `resolveSchedule(ctx)` and returns a `WorkingWeek.of(…)` — the core does
the DST and interval arithmetic over it, for the people the pause is assigned to (`ctx.assignees`) and the
tenant; `WorkingWeek.anyOf([…])` is a pool in several zones, any of whom may answer: working hours are
counted over the **union** of the schedules (overlapping hours once), working days are the earliest of each
schedule's own count, in its own zone. A holiday that must not go stale is a rule, `isHoliday(localDate)`
(asked once per date a walk crosses), beside `holidays`. A schedule with no working time in a year (a rule
that is always `true`) or an `anyOf([])` is refused: `[working-calendar.invalid]` at start for a declared
week, `PauseError.WorkingCalendar` (`invalid-schedule`) at run time for a resolved one.

**The grid's rule is pointwise.** An instant is working time when its local wall-clock time in `timeZone`,
on its local date, lies in some `hours` interval `[from, to)` and in no `breaks` interval, and its local
date is a working day and not a holiday. Working time between two instants is the real elapsed time of the
working instants between them. So "2 working hours" is always 2 real hours — an hour lost to a
spring-forward gap inside `hours` is simply not there (that day has one working hour less), in a fall-back
overlap each local minute occurs twice and **both** occurrences are working (a break 01:15–01:45 on New
York's 1 November is two 30-minute breaks), and nothing is counted twice or grows. `"24:00"` is the end of
the local date; a night shift is two intervals, `22:00`–`24:00` and `00:00`–`06:00`, none lost. No overnight
interval (`22:00`–`06:00`) in one entry. Time zones go through `Intl` (no new dependency).

**Computed once.** The deadline is calculated when the pause opens, **before the channel is asked**, and
stored in `expiresAt` (and `remindAt`); a re-entry of the step finds the record and never asks the calendar
again. A calendar changed later — a new holiday, another grid — does **not** move open pauses; change their
timeouts instead. A timeout change computes its new deadline the same way: `calendar.add(now, timeout)`, in the pause's
frame. No working-time run deadline: `app.execute(…, { deadline })` stays wall-clock and, as always, the
smaller deadline wins and a tie goes to the run — a working deadline later than the run's is fine, the run's
applies (`expiryBound` `RunDeadline`).

**The reminder.** Both working, on a `WorkingWeek`-backed calendar (a grid, `resolveSchedule`, `anyOf`):
`remindAt` is walked **back** `remindBefore` of working time from the deadline along the resolved schedule
(so a deadline the run's or a quorum's bound pulled in never leaves the reminder past it), and the units
need not match (`workHours(4)` before a `workDays(3)` deadline); for a calendar of the project's own that
only adds, `remindAt = calendar.add(askedAt, timeout − remindBefore)` and the two must count in one unit
(`mixed-units` otherwise). A working
`timeout` with a plain `remindBefore`: `remindAt = expiresAt − remindBefore`; a **plain** `timeout` with a
working `remindBefore` is `[pause.remind-before-working-without-working-timeout]` (a calendar can only add).
`[pause.remind-before-invalid]` compares the working amounts when both are working. A reminder is kept only
when `askedAt < remindAt < expiresAt`, checked after the run's or a quorum's deadline clamped `expiresAt` —
otherwise none.

**`setPauseTimeout` with working time.** `expiresAt = calendar.add(now, timeout)`, the reminder from `now` as
above. A **plain** `timeout` for a pause whose target reminds in working time is refused with
`PauseError.WorkingCalendar` ("it reminds in working time, so its timeout must count working time"); a pause whose target has no
calendar any more is refused working time the same way. The pause is unchanged on every refusal. **The calendar may take seconds, the write is
decided at its own instant:** the deadline counts from the call's start, but whether the pause is still open
is decided with the clock read after the calendar answered (and the store's compare-and-set takes that
instant as its `at`). A deadline that passed while the calendar computed is not moved — `PauseError.Closed`,
as for a plain timeout change, even when the expiry is still being handled (#1148).

**A calendar that cannot answer fails closed.** A throw, a timeout (the calendar's `timeout`, `sec(30)` unless it says otherwise, on the application's
clock), an answer that is not a valid `Date`, or a date not after `from`: the step fails and **nobody is
asked, no pause record is made** — `StepError.ExternalTask` (a question step) or `StepError.Agent` (an agent's
approval or question tool) with a `PauseError.WorkingCalendar` as its `cause` (`pause.working-calendar`;
`calendar` its name, `problem`: `calendar-failed` | `calendar-timeout` | `not-a-date` | `not-after-start` | `invalid-schedule` | `mixed-units`;
its message never holds the calendar's own error text, which is the cause only in-process); logged as
`pause.working-calendar-failed`. The step's re-entry asks the calendar again (no record was made). An
timeout change that meets the same rejects with that `PauseError.WorkingCalendar`. There is no fallback to wall-clock
time: that would be a deadline nobody asked for, silently. A grid with no working time at all — an unknown
time zone, no days, a bad interval, a break outside the hours, a malformed holiday, no working minute in a
week — is `[working-calendar.invalid]` when the application starts. So is a working span the grid cannot
reach within 25 years, counting its holidays: each can cost up to a day of working time, a `1 / days`
share of a week (a holiday on a day the grid does not work counts too, so the refusal can come earlier
than the walk would fail). The walk itself stays bounded (25 years plus the holidays, then a `RangeError`,
`calendar-failed` to the step): never a loop (#1148).

## Late answers (#939, #941)

A pause is answered once. Whoever comes later — a double click, a webhook that retries, a manager who
saw the message a minute after the deadline — gets `PauseError.Closed` (`pause.closed`), and nothing
moves: the error says **why** the pause is closed, so the answering side can tell the person.

<!-- snippet-context
import type { App } from "@agboss/core";
declare const app: App;
declare const pauseId: string;
-->

```ts
import { PauseError, PauseClosedReason } from "@agboss/core";

// the Slack webhook of "Approve": the pause may be closed by now
try {
  await app.resume({ pauseId, decision: { approved: true } }, { tenantId: "acme", actor: { id: "manager-17" } });
} catch (error) {
  if (!(error instanceof PauseError.Closed)) throw error;
  const sorry =
    error.reason === PauseClosedReason.Expired
      ? `Too late: the question closed at ${error.closedAt?.toISOString() ?? "an unknown time"}`
      : error.reason === PauseClosedReason.Answered
        ? "Someone answered already"
        : `The question is closed (${error.reason})`;
  console.log(sorry); // post it back to the manager
}
```

- **The deadline is the line** — an answer at or after `expiresAt` is `expired`, even if the expiry
  look has not moved the run yet ([A deadline for the answer](#a-deadline-for-the-answer-941)).
- **The reply is not read** — the check comes before a reply's interpreter is called, so a late reply
  costs no model call.
- **A recorded answer can still lose.** When an answer was recorded and then the run ended first (a
  cancel, the tree's end), nobody applied it: the pause closes _not taken_, the answer and who gave
  it stay in the audit trail, and the channel's optional `onPauseAnswerNotTaken(event)` is told
  ([Telling the channel and the listeners](#telling-the-channel-and-the-listeners-940)). Another answer
  to such a pause is refused `answered`: one answer was recorded already.
- **After the retention** (`retention.pauseRecords`, 24 h) the record is gone and the id is unknown:
  `PauseError.UnknownPause`. Over [A2A](A2A) a late follow-up is `-32004` with `a2a.pause-closed`.

## Asking the system instead of waiting for it: `poll` (#1492)

A channel that sent a pause to a system with no webhook — a CI run that takes an hour, a batch job, a ticket behind a
corporate network — or that lost a webhook in an outage, can **ask** how the pause stands. Give the `@Channel` a
`pollInterval` and a `poll(ask)` method; nothing else is new: no decorator, no flow step, no command. `send` and `poll`
return the same `ChannelOutcome`.

<!-- snippet-context
import { Injectable } from "@agboss/core";
import { days } from "@agboss/core/units";
import { Bool, Text } from "@agboss/core/dto";
export class CiOrderDto {
  @Text() branch!: string;
}
export class CiResultDto {
  @Bool({ prompt: "whether the run passed" }) passed!: boolean;
  @Text({ prompt: "where its logs are", optional: true }) logsUrl?: string;
}
@Injectable({ effect: "reads" })
export class CiReadPort {
  getRun(_runId: string, _options: { signal: AbortSignal }): Promise<{ status: string; conclusion: string; logsUrl: string }> {
    return Promise.resolve({ status: "completed", conclusion: "success", logsUrl: "https://ci.example/logs/1" });
  }
}
@Injectable({ effect: "writes-idempotent", reason: "the run is dispatched under the pause's id: a repeat starts nothing new" })
export class CiWritePort {
  dispatch(_branch: string, _options: { idempotencyKey: string }): Promise<{ id: string }> {
    return Promise.resolve({ id: "run-1" });
  }
}
// @snippet
import { Application, Ttl, Workflow, WorkflowFinish, WorkflowStart, onStart, toExternalTask } from "@agboss/core";

@WorkflowStart({ name: "ci-workflow-start", description: "A branch to wait a CI run for", input: CiOrderDto })
export class CiWorkflowStart {}

@WorkflowFinish({ name: "ci-workflow-finish", description: "How the run stands", output: CiResultDto })
export class CiWorkflowFinish {}

@Workflow({
  name: "ci-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(CiWorkflowStart).toExternalTask(WaitForCiExternalTask).toFinish(CiWorkflowFinish)],
})
export class CiWorkflow {}

@Application({
  name: "ci-application",
  version: "1.0.0",
  workflows: [CiWorkflow],
  channels: [GithubCiChannel],
  providers: [CiReadPort, CiWritePort],
})
export class CiApplication {}
-->

```ts
import { Channel, ChannelOutcome, ExternalTask, PauseRespondent, type ChannelAsk, type ChannelPollAsk } from "@agboss/core";
import { hours, minutes, seconds } from "@agboss/core/units";

@ExternalTask({
  name: "wait-for-ci-external-task",
  description: "Waits for the CI run of a branch",
  input: CiOrderDto,
  output: CiResultDto,
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
})
export class WaitForCiExternalTask {}

@Channel({
  name: "github-ci-channel",
  description: "Dispatches a CI run and asks how it stands",
  target: WaitForCiExternalTask,
  ttl: hours(24),
  timeout: seconds(15), // bounds one send() or one poll()
  pollInterval: minutes(2), // enables the polls
  maxPollInterval: minutes(10), // the ceiling of the backoff after failures
  deps: [CiReadPort, CiWritePort],
})
export class GithubCiChannel {
  constructor(
    private readonly read: CiReadPort,
    private readonly write: CiWritePort,
  ) {}

  async send(ask: ChannelAsk<WaitForCiExternalTask>) {
    // the pause's id is the channel's idempotency key: a send made again after a crash starts no second run
    const run = await this.write.dispatch(ask.input.branch, { idempotencyKey: ask.pauseId });
    return ChannelOutcome.awaitReply({ externalRef: run.id, nextPollIn: minutes(1) });
  }

  async poll(ask: ChannelPollAsk<WaitForCiExternalTask>) {
    const run = await this.read.getRun(ask.externalRef ?? "", { signal: ask.signal });
    if (run.status !== "completed")
      return ChannelOutcome.awaitReply({ nextPollIn: ask.attempt < 5 ? minutes(1) : minutes(3) });
    // a failed run is an answer (it wakes the fixer), never a thrown error
    return ChannelOutcome.decided({ passed: run.conclusion === "success", logsUrl: run.logsUrl });
  }
}
```

- **What `poll` is asked**: `ChannelPollAsk` — `pauseId`, `externalRef` (what `send` or an earlier `poll` returned), `input`,
  `toolCall`, `askedAt`, `expiresAt`, `attempt` (this poll's number, from 1), `lastPolledAt`, `refusedCandidateIds` and `lastRefusedCandidateId` (the candidates
  the core refused on earlier polls, see below) and a `signal` that aborts at
  the channel's `timeout` and when the instance stops. It runs in the pause's execution frame, like a notice hook.
- **When it runs**: the first poll is due `nextPollIn` (else `pollInterval`) after `send` returned — never before, so a
  poll never races an unfinished `send` or the re-send of a reassigned pause. Each `poll` that waits on says when the next
  one is due; a `nextPollIn` is held to `[seconds(5), maxPollInterval]`. A pause past its deadline is the expiry's alone, and a
  pause whose channel has no `poll` (or that was opened under a build without one) is left to its webhook and its deadline.
- **`ChannelOutcome.decided(answer)`** answers the pause — validated against the target's output DTO like a reply — and is
  recorded as `PauseResolution.DecidedOnPoll`: no one answered it (no `actor`, never a delegate's mark), the answer is in
  `result.record.pauses` and in `agboss eval` cases beside a person's, and the workflow goes on as if a webhook had answered.
  A webhook's `app.resume` and a poll's answer record **exactly once** — they are compare-and-sets of the one pause, like an
  expiry and a cancel: the loser changes nothing and no step runs twice.
- **Who answered, as the channel's system verified it** (#1520): `ChannelOutcome.decided(answer, { actor })` names the person
  a NAT-free poll found (a GitHub comment's author, a Slack button's user), and `ChannelOutcome.replied(text, { actor? })` hands
  a person's free-text reply to the target's `@ChannelInterpreter`, read exactly as `app.resume({ reply })` reads one (its model
  call counted the same way, the spend carried to the step). The actor is checked before anything reads or writes it —
  `{ id, orgId? }` of key texts (a zero-width space, a control character, a text not in NFC is refused), on a pause a
  delegate answers (an owner's pause is answered by `ownerId`, never through a poll), one of the pause's assignees, or the target's `permitAnswer` asked
  with it, fail closed. A refusal — the actor, `permitAnswer`, or a reply no interpreter could read
  (`PauseError.UninterpretableReply`) — leaves the pause **pending**: nothing is marked or recorded, the log says
  `pause.poll-rejected` (the error's names only, never the actor or the reply), no failure is counted, and the next poll
  comes at `pollInterval`. A recorded actor is the answer's `actor`, kept only in the pause and history rows an
  anonymisation reaches (`pauses`, `paused_executions`, `pause_notices`, `pause_answers`, `execution_history.pauses[]`,
  indexed in `agboss_actor_index`, written through the `agboss_actor_rewrites` guard: an actor anonymised while its poll was in
  flight is written as its pseudonym) — never the audit log, a checkpoint or a prompt: an approval's `by` is `"an approver"`.
  `app.eraseData({ actorId })` removes it with every other place the actor is named. No `actor` (a CI run, a batch job) is
  the default: the channel decided, nobody's permit is asked, its name is the approval's `by`. An `actor` on an outcome
  `send` returns is ignored (a first send decides as the channel); `replied` is a `poll` outcome only.
- **When it fails**: a throw, a call past the `timeout`, a value that is no outcome, a `nextPollIn` that is no positive
  finite duration, an `externalRef` that is no key's text or an answer that fits no DTO — none fails the workflow. The log says
  `pause.poll-failed` or `pause.poll-invalid-outcome` (no payload, no message), `agboss.instance.pauses.poll_failures` counts it,
  and the next poll comes after `pollInterval`, twice that, four times, … up to `maxPollInterval` (default
  `max(4 × pollInterval, 10 minutes)`); one that answers resets the run of failures.
- **Many instances, one poll**: every instance's `PollLook` reads the due polls (`findDuePolls`) and **claims** one with an
  atomic compare-and-set under a random token, until the channel's `timeout` plus ten seconds (`claimPoll`): of any number
  of instances exactly one polls a due pause per claim window. The poll's next schedule, its answer and the claim given back
  are written only for the token's holder — an instance that died mid-poll leaves its claim to lapse and a peer polls
  again; one that stalled past its claim and woke up finds the token no longer the pause's and changes nothing. A poll
  may therefore run twice for one pause (the channel's `poll` is at-least-once, like `send`), never record twice.
- **Never against a tree that cannot move**: a tree held by the framework ([below](#when-the-framework-holds-the-execution-1458)),
  paused from outside (`app.pause`), cancelled or stopped is not polled, and a poll that finds its tree frozen when it
  ends gives its claim back instead of recording; the schedule is kept, so the lift polls at the next tick (the time held is
  not added to a poll's schedule). A build that could not continue the execution — another snapshot with a problem at the
  resting node, or a rank below that of the build that took it last ([ADR-0043](ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots)) —
  does not poll it, so an old instance of a rolling deployment never polls for a pause it could not continue. A checkpoint no key
  opens holds the tree (#1458) instead of retrying.
- **`poll` reads only** ([A write is checked twice](ADR-0041-A-write-is-checked-twice)): a call through a port that
  writes, reached from `poll` through the class's own methods, or any use of `Idempotency`, is `[effect.unprotected-write]`
  in `agboss check` and is refused at run time before the port acts; `testUnit(GithubCiChannel)` runs `poll` under the same
  guard. Put a write in `send` (keyed by `ask.pauseId`), or in the workflow.
- **Assembly checks**: `[channel.poll-interval-required]` (a `poll` method with no `pollInterval`),
  `[channel.poll-handler-missing]` (`pollInterval` or `maxPollInterval` with no `poll`) and `[channel.poll-interval-too-short]`
  (under `seconds(5)`, not a finite number, or a ceiling under the interval).
- **Not in scope**: a cron or `@Schedule` that starts workflows (start them from outside with a deterministic `executionId`, which
  makes the start exactly-once), and a poll with no instance alive: with every instance stopped nothing polls until one
  starts — it then polls every overdue pause that is not past its deadline at once.

### Official channel packages and their contract (#1520)

`@agboss/github`, `@agboss/telegram` and `@agboss/slack` (repositories `agbossjs/github`, `agbossjs/telegram`,
`agbossjs/slack`; no vendor SDK) are channel transports: a `@Channel` for your target, a signed webhook listener
(`githubWebhookListener`, `telegramWebhookListener`, `slackWebhookListener`, beside `mcpHttpListener`) and a mode with no
inbound port (`startTelegramPolling(app, options)`, `startSlackSocketMode(app, options)`, or the channel's own `poll`). Each
proves itself with `channelTransportContract({ name, replayWindow?, neverRedelivers?, secretHeader?, harness })` from
`@agboss/core/testing/contracts`: over its own fake of the vendor and a fake tenanted application the contract gives it
(`ChannelTransportApp` — what a listener takes; an application of `createApp` is one: it has `enqueueResume` and no `resume`), a tampered request is `401`, one older
than `replayWindow` on the application's clock is `401` (a vendor that stamps no time refuses a redelivery by its delivery id),
a valid answer is recorded once as the verified actor with its tenant looked up, an answer nobody can take is let go after `ANSWER_RETRY_FOR` with the person told once, an answer refused for good (another person's, one to
a closed or unknown pause, an invalid or unreadable value, a held execution) gets a `2xx` and nothing is recorded, one the
application could not record gets a `5xx` and its redelivery is recorded once, a listener does not start where nobody continues an answer, an answer that arrives off the pause's card (its delivery ref is not the
pause's `externalRef`) is not resumed, the NAT-free mode does the same with no inbound port (`decided`/`replied` with the actor,
or `app.enqueueResume`), each of `onPauseClosed`, `onPauseTimeoutChanged`, `onPauseExpiring` and `onPauseReassigned` delivered twice
with one `deliveryId` edits the vendor's message once — on a second pod too — and a send with `ask.replaces` takes the old
message's buttons off. Their releases are in the CLI's provenance table, so `agboss gate run protected` verifies them like the
stores.

**What a transport author writes for the contract (#1565)**

- **Find the card from the event, not from memory.** Every notice a channel is told — `onPauseClosed`,
  `onPauseAnswerNotTaken`, `onPauseTimeoutChanged`, `onPauseExpiring`, `onPauseReassigned`, `onPauseJoinFailed` — carries
  `event.externalRef`: the `externalRef` your `send` returned in `ChannelOutcome.awaitReply({ externalRef })`. A notice is
  delivered to any pod, not the one that sent the card, so a per-pod map of sent cards finds nothing there; encode what you need
  to reach the card (a chat and message id, an issue and comment id) in that ref and edit by it. A pause whose `send` returned
  no ref (or an empty one) is told with no `externalRef` key: make the notice a no-op and log it at debug — never search for
  the card by a marker or guess it.
- **Find the pause with `findChannelPauses`**, from `@agboss/core/channel-transport`, an entry for transport packages only
  (`agboss/no-internal-import` refuses it in a project):
  `findChannelPauses(app, { channel, pauseId?, externalRef?, anyStatus?, tenantId? | allTenants?, cursor?, limit? })` gives `Page<ChannelPause>` —
  `pauseId`, `tenantId`, `status`, `kind`, `target`, `channel`, `externalRef`, `askedAt`, `expiresAt`,
  `assigneeGroups`, `assigneeOrgId`, and nothing the person wrote or was asked. The persons it is for are left out on purpose: the
  core checks them when the answer comes. Its `externalRef` is as your `send` returned it, where `app.listPauses` masks it by the PII policies: a Slack `ts` or
  a chat id looks like a phone number, and a masked one never matches. By `pauseId` it gives the pause in any status, else the
  pending ones (with `externalRef` and `anyStatus: true` the closed ones of that message too); a query that names no `channel` is `ValidationError.DtoInvalid`, so a listener never
  answers another channel's pause, and one that names no tenant in an application with a `tenantContext` is
  `ValidationError.TenantRequired`: a listener of every tenant says `allTenants: true`. `app` is the
  instance `createApp` or `testWith` gave, not a wrapper of it. Never log a reference, show it to an operator or hand it to the application.
- **Record the answer, then acknowledge** (#1614). Give every answer to `app.enqueueResume({ pauseId, decision | reply }, { tenantId,
  actor })`: it is validated and written before the call resolves, and a worker continues the execution. Never wait for `app.resume` in
  a webhook, nor fall back to it: a vendor gives a few seconds and delivers again. An answer is recorded once however often it is
  delivered, on whichever pod; report `accepted` to `reportChannelInbound` once it is. An instance that also runs the background
  continues the execution at once; an `Ingress` one leaves it to a worker, which the store wakes, or whose next sweep takes it, up to
  30 s later ([Several instances](Several-instances#an-answer-wakes-a-worker-1614)).
- **Tell a refusal from a failure** with `channelRefusalOf(error, { answeredAt, now, retryFor? })` (`@agboss/core/channel-transport`): `{ reason, closedAs?,
  expected?, mayPass? }`, and for what no redelivery changes — `closed` (a second delivery of a recorded answer too: `closedAs` is `answered`),
  `unknown-pause`, `wrong-person`, `invalid-value`, `not-understood` (tell the person `expected`), `on-hold`, `limit-reached` — answer
  a `2xx` and tell the person why. `not-possible-now` alone may have `mayPass: true`: nobody could check the answer now — this build has not the
  pause's channel or target or may not continue the execution, as in a rolling deployment, or `permitAnswer`, a directory or the
  interpreter failed. Nobody refused the person: tell them "We could not check your answer yet. We keep trying for a few
  minutes and it may still count; you need not answer again.", once however often the answer is delivered, answer a `5xx` and forget the delivery id. `undefined` is a failure that may pass (a store that is down, a
  pod that stops): answer a `5xx` and forget the delivery id, so the redelivery is taken.
- **A `5xx` has an end: five minutes after the answer was given** (`ANSWER_RETRY_FOR`). `answeredAt` is the vendor's own time of the
  event, or when your transport first saw it, the same at every delivery; `now` is `app.resolve(Clock).now()`. Past it every
  failure is `not-possible-now` without `mayPass`: acknowledge it with a `2xx`, tell the person "We could not confirm your answer. Look
  at the card before you answer again.", and log the error. Never say that the answer was not taken: a store whose reply was lost
  after its write recorded it. Somebody who read the first text reads this one too, so the two must differ. So a pause that can
  never be answered costs a few failed deliveries and not the webhook. Vendors differ: Slack's Events API delivers again at once,
  after 1 minute and after 5, and may switch off the subscription of an app that gets 1,000 events an hour or more when over 95 % of
  its deliveries within 60 minutes fail; Telegram repeats an update and gives up after a number of attempts it does not name; GitHub never delivers again by
  itself. Give a shorter `retryFor` where a delivery that waits holds up the others: a finite time of more than zero, given to
  `assertTakesChannelAnswers` too, which refuses any other at the start (`[channel.retry-for-invalid]`). In a mode with no inbound port, keep such an answer beside the queue and read on.
- **Where the vendor never delivers again, tell the person at once.** GitHub repeats a failed delivery only when somebody asks it to, and
  Slack never repeats a click. A failure within `retryFor` of the answer is a `5xx` there too, so that the vendor lists it as failed.
  Nobody tries again, so do not say so: for `undefined` tell the person "We do not know whether your answer was saved. Look at the
  card before you answer again.", and for `mayPass` "We could not check your answer. Look at the card before you answer again.", each
  once for an answer. Set `neverRedelivers: true` on the contract's target: it then demands that text, where it otherwise demands that nobody is told of a failure that may pass.
- **An answer to a pause of a renamed channel is not lost in silence.** `findChannelPauses` by a `pauseId` or an `externalRef` rejects with
  `PauseError.PermissionDenied` when the open pause it names was asked through a channel this build has no longer: give the error to
  `channelRefusalOf` as one of `app.enqueueResume`. The log says `pause.channel-not-found` with the old name and the listener's. A
  pause of another channel this build does have is still not found, and so is one of a workflow this application does not have: on a
  store that several applications share, the listener of its own application answers for it.
- **A second delivery is told "already answered", never "you answered this".** The redelivery of an answer that was recorded and a
  second person's click both find the pause `closed` with `closedAs: answered`: the application does not say whose answer it was.
  Word the message to the person so that it is true for both, and acknowledge it with a `2xx`.
- **Tell a late answer once, and only a clear one.** A click, a command with the pause's id and a direct reply to the card itself mean
  the closed question: say that it is closed, once for a pause and a person. Look a direct reply up again with `anyStatus: true` when no
  open pause has that card. Plain talk in a thread under a closed card gets no word from the bot; a vendor whose thread messages do not
  say which message they answer (Slack) tells only clicks.
- **Require the channel's name.** Two channels of one application may give the same reference, and a pause id says nothing of
  the channel it was asked through: take the `@Channel`'s name as a required option of the listener and pass it to
  `findChannelPauses`. The contract gives it to your harness as `context.channel`.
- **Say what you verify, and hand over the proof.** Declare `verifies` on the channel class, and give a person your vendor's
  request or API shows in a group as `verifiedActor({ id, orgId }, { groups: [chatId] })` (`@agboss/core/channel-transport`), to
  `app.enqueueResume` or in `ChannelOutcome.decided` and `replied`. Name only what you verified for this answer (Telegram's
  `chat.id`, the membership GitHub's API answers), and no group when the vendor cannot be asked.
- **Check the instance when the listener starts**: `assertTakesChannelAnswers(app, { isTenantNamed })` throws `ConfigError.Option`
  (`[channel.answers-not-continued]`) where a recorded answer would never be continued — an instance that only reads its stores, an
  `Ingress` or `Api` one whose pauses are in its own memory. It passes on `ExecutionRole.All` and on an `Ingress` with a shared
  storage, and does not ask whether a worker is alive at this moment. `isTenantNamed` says that the listener was given a tenant, a way
  to tell one, or `allTenants: true`. Where the application declares a `tenantContext` and it is `false`, the start is refused too
  (`[channel.tenant-not-named]`): no answer could be recorded, and the person who answers would be the first to notice. The contract
  has a case for it: when `context.isTenantNamed` is `false`, your harness gives its listener neither a tenant nor `allTenants`.
- **Bind every inbound answer to the card.** The pause's `externalRef` is on `findChannelPauses(app, { pauseId })`. An answer
  (a click, a comment, a slash command) whose own message is not the one the ref names is not resumed, however well it is
  signed; a pause with no recorded ref answers nothing. The contract's `TransportDelivery.OffCard` answer proves it, by webhook
  and with no inbound port.
- **The harness gives the contract two more things.** `harness.externalRef` is the ref its channel's `send` returned for
  `TRANSPORT_PAUSE` (the contract records it on the fake application's pause, as the core does) and `harness.anotherPod()` is
  a second channel instance over the same fake vendor with none of the first's memory. `TransportAnswer.delivery` says where an
  answer arrives (`TransportDelivery.OnCard`, the default, or `OffCard`): write an `OffCard` one on another thread, chat or
  message than the card.
- **A shared-secret header instead of a signature.** A vendor that signs no body (Telegram's `X-Telegram-Bot-Api-Secret-Token`)
  names its header in `secretHeader`; the contract then asks, instead of the tampered-body case, that a request missing the
  header or carrying another value is `401` before its body is read — an unreadable body with the wrong secret is still `401`,
  never `400` — and that nothing is resumed. The request your harness's `webhookRequest` returns must carry the header.
- **The fixtures are public.** `FakeTransportApp`, `TRANSPORT_PAUSE` and `TRANSPORT_TENANT` are exported from
  `@agboss/core/testing/contracts` for the package's own tests: `new FakeTransportApp(clock)` is an application whose
  pause `findChannelPauses` finds (`recordExternalRef(ref)` gives it the card), answers `enqueueResume` as the core does (`recordThenFailWith(error)` records and then fails, `failWith(error)`
  makes the next one fail), and `resolve`s the three
  services a listener or a poller needs: `Clock`, `Logger` (its entries are `app.logged`) and `RateLimitRepository` (in memory).
- **Which clock.** Inject `Clock` (`deps: [Clock]`, `app.resolve(Clock)`): the application's business clock, which is the
  runtime's in production and under `testWith`. `RUNTIME_CLOCK` is the stores' token (`@agboss/core/stores`), for what leases
  and fences: a transport package does not need it.
- **A resolved `Secret` in a test.** `testSecret("ghp_x")` from `@agboss/core/testing` is a `Secret` whose `reveal()` gives the
  value, as `defineEnv` hands it to a component; a package that types a setting as `Secret` builds it by hand in a unit test
  with it. In production a secret comes from a process variable or from a cloud store bound to it.
- **A channel's types in a unit test.** `PauseInputOf<TTarget>` (and `PauseOutputOf`) are looked up in the types
  `agboss check` generates, and give `MissingGeneratedTypes` without them — on purpose: a target the generator has not seen has no
  type to trust. A package's own unit test, which has no generated file, types its channel's notice handlers through the
  contract's erased `TransportChannel` and passes `input` as data, or casts the event once at the call (`event as never`).
- **Polling.** `testUnit(Channel)` hands out the channel with `poll` under the read-only effect guard; every method runs on
  the channel itself, so a `#private` member of your class works in `send`, `poll` and the notices alike. `poll` is told
  which candidates the core refused (#1569): name the candidate of an outcome, `ChannelOutcome.decided(answer, { candidateId })`
  or `ChannelOutcome.replied(text, { candidateId })` (an opaque id of 1 to 256 printable ASCII characters without a space,
  such as a comment id — never the text), and when the core refuses it (`permitAnswer`, the respondent, the answer DTO, a reply
  no interpreter reads) the id is kept on the pause, deduplicated, newest last and at most 64, and handed back on every
  later poll as `ask.refusedCandidateIds` (empty when none) and `ask.lastRefusedCandidateId`. Skip those and the thread is
  not rescanned from its first refused comment, nor a model interpreter called again for it. They are cleared when the pause
  closes or is reassigned. A malformed id is an invalid outcome (backed off, nothing kept); a channel that names no
  candidate keeps its own cursor (`ask.attempt`, `ask.lastPolledAt`) as before. A store keeps them inside the pause record
  (`PausePollFields.refusedCandidateIds`, written by `reschedulePoll`'s `PollSchedule.refusedCandidateId`): no schema change.

In a test, `testWith(App)`'s clock drives the polls: `await clock.advance(minutes(2))` runs the due ones and waits for them
to settle; `testUnit(GithubCiChannel).run((channel) => channel.poll(ask))` calls `poll` on its own.

## When the framework holds the execution (#1458)

A pause waits for a person; a **hold** waits for an operator. When the framework cannot continue a tree safely — a
checkpoint value no key opens (a lost or rotated-out `piiSecret`, #1401), a node whose required input has no value, a
value restored under another configuration that no longer fits its DTO — it freezes the tree in its own
`frameworkHold` slot instead of failing it or running the step on wrong data
([ADR-0040](ADR-0040-A-tree-that-cannot-be-continued-is-held-not-failed)). The call that met it resolves
`ExecutionStatus.Paused` with `isHeld` and a `holdReason` (`checkpoint-unreadable`, `required-input-missing`,
`restored-value-invalid`); the thread's status is `held`; nothing is undone and the checkpoint is as it was.

While a tree is held nothing moves it: `app.resume` of an answer is refused (`ExecutionError.Held`), an expiry, a
reminder, `app.setPauseTimeout` and `app.reassignPause` wait. The hold is a slot beside an operator's `app.pause`:
`app.unpause` clears the pause only, `app.liftHold` the hold only — with both set the tree stays frozen until both are
cleared.

- **See them.** `app.listHeld({ reason?, heldByBuildId?, limit?, cursor? })` pages the held executions (id, thread,
  reason, build, when held, whether a lift began); the `held-executions` readiness component is `Degraded` while any is
  held, `agboss.cluster.executions.held` counts them and `agboss.instance.executions.held` is expected to stay at zero.
  On the command line: `agboss holds list`.
- **Lift them** once the cause is fixed — a rollback, the restored `previousPiiSecret`, a build that fits —
  `app.liftHold({ heldByBuildId })`, or `agboss holds lift --build <id> --yes` (`--dry-run` shows which). Each tree
  continues from the step it was held at, once. **The time held does not count**: every open pause's deadline, reminder and
  total wait moves later by the time the tree was held, clamped to the run's and a quorum's deadline (a pause that had
  expired before the hold is not revived), so a deployment's fault sets off no batch of `onExpired`. The lift is
  crash-safe: it latches `lift_at` first and shifts each pause once per hold epoch (`shifted_hold_epoch`), so a lift that
  died half way is finished by calling it again — nothing is shifted twice and the downtime between is nobody's.
- **End them.** `app.cancelHeld(…)` / `agboss holds cancel` runs each tree's undo now; one whose undo is blocked (its
  checkpoint cannot be unsealed, or an undo step does not fit the running build) fails closed with
  `ExecutionError.HoldUndoBlocked` — its hold and checkpoint untouched, `forgetTree` never called. When a key is lost for good,
  `app.stop` overrides the hold, undoes nothing and keeps a header-only `Stopped` record flagged `checkpointUnreadable`.
  An undo that meets a stored outbound call nothing can read holds its tree the same way, and `app.stop` ends that tree
  also after a cancel, its record naming what is left undone
  ([Rollback](Rollback#an-execution-that-ends-without-a-finish)).

## Steering an execution: `app.steer` (#1529)

An operator who watches a long run may see an `@Agent` heading the wrong way. `app.steer(threadId, { actor,
instruction, agent?, unpause?, tenantId?, ownerId? })` records a **directive** on the thread's live execution — running
on any instance, frozen by `app.pause`, or resting at a `@ToolApproval` or an `@ExternalTask` — and the next `@Agent`
model call of the tree reads it once, inside the run's trusted `<system-reminder token="…">` as
`Operator directive: …`. Nothing that ran runs again, no checkpoint is touched, no step DTO, path scope, budget, router
branch or approval rule changes.

```ts
import type { App, SteerOutput } from "@agboss/core";

export function steerResearch(app: App, threadId: string): Promise<SteerOutput> {
  return app.steer(threadId, {
    tenantId: "acme",
    actor: { id: "ops-lead", orgId: "ops" }, // required: who steers
    instruction: "Answer in bullet points",
    agent: "research-agent", // optional: only this agent reads it (its class or its name)
    unpause: true, // optional: lift app.pause once the directive is durable
  });
}
```

- **Where it is kept.** At most one directive is pending per tree, on the tree's fence row (`agboss_tree_fences.pending_steer`,
  beside the operator's pause and the framework's hold — never in a cluster's lease marks): the instruction masked by the
  workflow's PII policies and, when the application names `piiSecret`, AES-256-GCM sealed (bound to the tree and the
  directive; read with `previousPiiSecret` after a rotation, its masked text when no key opens it — `steer.unsealable`).
  The row carries **no actor**. A second directive before any agent read the first replaces it (`steer-superseded`).
- **Who steered** is recorded, not shown: a `steer` row of the thread's status history (`StatusTrigger.Steer`, the status
  unchanged, `actor` = the actor's id, `reason` = `steer <steerId>`) written in the directive's own transaction, and an
  entry of the execution history's `steers[]` (`{ steerId, status, actor, targetAgent?, createdAt, settledAt?,
  consumedBy?, consumedByExecutionId? }` — never the instruction). Both are under the actor write guard and anonymised by
  `app.eraseData({ actorId })`; a tenant's, owner's or thread's erasure clears `pending_steer`.
- **Who reads it.** Before each model call an agent of the tree claims a directive that names no agent or names it, under
  the call's own key: a step replayed after a crash or a takeover reads it again, no other call or agent does. When a model
  call answered — text or an answer tool — while a directive for that agent waited and `maxModelCalls` leaves a call, the
  answer is set aside, the directive follows it and the model is asked again. A child workflow's agents read their root's
  directive.
- **A directive for an agent that never runs again** is delivered to no other: when the tree ends (finished, failed,
  cancelled, stopped) an unread directive is cleared and recorded `missed-target-agent` (a warning
  `steer.missed-target-agent`, the history entry, `onExecutionSteered`) — the workflow does not fail. A steer that lands
  as its tree ends is cleared the same way and refused.
- **Refused, nothing written:** no `actor` or a blank id, an empty instruction (or one over 16 KiB of UTF-8), an agent the
  workflow and its children do not run (`ValidationError.DtoInvalid`); another owner's thread
  (`ExecutionError.ThreadOwnerMismatch`); a thread with no live execution or one being cancelled or stopped
  (`ExecutionError.AlreadyTerminal`); a held tree (`ExecutionError.Held` — lift the hold first); an erased tree
  (`ExecutionError.Erased`); a tree an erasure blocks (`ErasureInProgressError`).
- **`unpause: true`** lifts an operator's pause only after the directive is durable, through `app.unpause` (the call returns
  once the tree rests or ends, `unpaused: true`); a thread not frozen from outside is left as it is (`unpaused: false`).
  A step cannot ask it for the execution it runs in: `PauseError.OwnExecution`, no directive recorded
  ([App](App#appcancelthreadid--tenantid-ownerid-)).

On the command line: `agboss steer <threadId> "<instruction>" --actor <id> [--agent <name>] [--unpause]` ([CLI](CLI)).
Every outcome is told to observers ([Observability](Observability#operator-directives-1529)).

## Concurrent answers

A resume has two phases (Q58): **1. record the decision** — after the credential check and the
validation, the root's record of a resting tree is made `running`, then the pause goes from
`Pending` to `Resolved` atomically; a second resume of the same `pauseId` gets `PauseError.Closed` and
moves nothing. A resume whose process dies after phase 1 leaves a `running` root: recovery
([Several instances](Several-instances#recovery)) takes its lease and continues it with the recorded
decision, once (#850). **2. move the tree** — the call takes the tree's
lease ([Several instances](Several-instances#the-execution-lease)) and continues with **every**
resolved pause of the tree in one pass (one LangGraph `Command({ resume })` mapping each pause's
interrupt id); before it lets the tree rest paused it takes the pauses resolved meanwhile (the
drain), so no recorded decision waits for another webhook. A call that finds the lease held waits
until the holder ends its pass and returns the tree's current `ExecutionOutput`, its decision taken;
if the holder's lease expires meanwhile, the waiting call takes it and goes on. A reply that lands
while the channel's `send` is still returning (a fast webhook) is taken by the step at once — the
call does not pause at all.

A tree whose holder died with nobody waiting is picked up by the
[recovery](Several-instances#recovery) of interrupted executions, which takes the resolved pauses
first.

## Testing

`app.resume(…)` in a test answers like a webhook: a `ThreadOwner` pause by
`result.pending[0].pauseId`, a `Channel` pause by the `pauseId` your test implementation of the target
was sent. `AutoApproveChannel` / `AutoRejectChannel` named on a tool decide at once (no pause), and
`mockService(Implementation).send.mockResolvedValue(ChannelOutcome.decided({ approved: true }))` scripts a
role's implementation ([Testing](Testing)). `testWith(App, { instances: 2 })` answers two pauses of
one tree from two instances at once. A model reply interpreter is scripted by what it reads —
`mockModel(RefundReplyInterpreter).when({ reply: "ok, but only half" }).thenReturn(replyWith(ToolCallApprovalDecisionDto, { approved: true, … }))`,
one on a decision model by its yes / no — `mockModel(DepositReplyInterpreter).thenReturn(decideWith({ approved: 0.9 }))`
(#267 S124) — and a code one replaced with
`mockService(Interpreter).interpret.mockReturnValue(ChannelInterpretation.understood({ approved: true }))`
(`mockModel` of a code interpreter is a setup error: it calls no model). Retention is tested with `clock.advance(…)`: the sweep runs on the
test's clock.

To test a pause's whole life through a vendor channel — the card posted, the reminder and the expiry on the
working calendar, a reassignment (the old card's buttons off), a new deadline, a button or a free-text reply through
the interpreter and `permitAnswer`, a `poll` — without the vendor's client, use `testWith(App, { simulateChannels: true })`
and its `channelSimulator` fixture, at `$0` ([Testing](Testing#channelsimulator--the-applications-channels-at-0-1622)).

## Not yet

An agent asking an external task as one of its tools is #712. Choosing a channel implementation per environment (a terminal in dev, Slack in prod) is a
documented limit: one implementation per application.
