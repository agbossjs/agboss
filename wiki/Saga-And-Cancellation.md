# Cancellation and idempotency

Workflows that call external APIs (payments, bookings) need to **undo** what they already did when a
later step fails. There is no saga engine: an action declares its undo action
(`@Action({ compensateWith, committedBy })`, #339), and a side path after a failure runs it, newest
first — checked by `agboss check`, see [Rollback](Rollback) and
[ADR-0020](ADR-0020-Declared-compensation). Where no path can say it (a cancel, an uncaught
failure or limit, an aborted child, a failed join's finished branches) the framework undoes by
itself, newest first (#340, [Rollback](Rollback#an-execution-that-ends-without-a-finish)); the side
effects of an agent's tool calls are not undone. The explicit form:

```ts no-check: the pattern only — the full, compiled example is on the Rollback page
onStart(OrderWorkflowStart)
  .toAction(ChargeCardAction)
  .toAction(BookHotelAction)
  .onError(HotelUnavailableError, toAction(RefundPaymentAction).toFinish(NotBookedWorkflowFinish))
  .toFinish(BookedWorkflowFinish),
```

## A flow too large to check

`agboss check` follows every combination of open undoable actions. A router that runs or skips an undoable step doubles them. When
they are more than 20,000, the check follows the actions one by one and in pairs, so 40 such steps are no problem (#1749). Only
actions that share **one** undo action must be followed together, because a visit of that undo action closes the newest of them:
about eleven such steps are too many. The flow is then refused with `[flow.analysis-too-large]`, also when it is right: what was not walked is not proven (#1756). The message
names the undo action and the actions that share it. Steps that always run cost nothing here.

What to do, in this order:

1. **Give each action an undo action of its own.**
2. **Decide inside the action.** The step always runs and does nothing when there is nothing to book; its undo accepts that.
3. **Commit earlier.** `committedBy` closes a group of actions when the business allows it.
4. **Move a group into a child workflow.** Its actions are not part of the parent's walk. When a later step of the parent fails,
   the framework undoes what the finished child left open before the side path starts, which needs no undo action for it. Not for
   a side path that tries again and keeps the bookings; a `committedBy` stands in the same child as its action.

## Global cancellation

`app.cancel(threadId)` stops a running run **softly**: the run stops before its next model or tool call
and `execute` resolves with `status: ExecutionStatus.Cancelled` (a cancel is an outcome, not an error, #1341). A paused run is dropped
instead (its `resume` then throws `PauseError.Closed`, `reason: cancelled`). `cancelled` is `false` when the thread had
neither.

**The undo on cancel (#340 PR 3).** A cancelled execution's open undoable actions
(`@Action({ compensateWith })` not yet committed or undone) are undone, newest first, before it
ends (`CompensationReason.ExecutionCancelled`). A running one resolves cancelled
once its holder has undone them (`app.cancel` itself returns at once). A paused one is cancelled
under its lease: its pauses are withdrawn first (their channels told, #337), then the undo runs —
each undo action bounded by `compensationTimeout` — and `app.cancel` returns `{ cancelled: true, isUndoPending: false }`
after it, or `isUndoPending: true` when it takes longer (below); a paused child's actions are undone with its parent's. An
undo that fails does not stop the others (#340 S7): when `app.cancel` runs the undo itself — a paused tree, where
`isUndoPending: false` means every undo succeeded — it **rejects with `ExecutionError.CompensationFailed`**
(the tree is cancelled all the same, its record failed
with that error and `onExecutionError` given it); when it only aborts or requests the stop of a
running pass, the holder's `app.execute` / `app.resume` rejects with it. Committed actions and
actions a side path already undid are left as they are. While the undo runs the execution's record
stays `running`: an instance that stops or crashes mid-undo leaves the rest to another instance,
which finishes it — the undos done are not run again
([Several instances → An undo interrupted mid-way](Several-instances#an-undo-interrupted-mid-way)).

**A child that runs on another instance (#1850).** With `ChildPlacement.AnyWorker` a child's step may still work when its
tree is cancelled. The tree then stays `running` and undoes nothing until that instance has returned the step, so that
what the step still completes is undone too, once. It waits as long as the instance keeps the child's lease: nobody else
could undo later what that step does. After `compensationTimeout` the wait is logged once
(`compensation.child-still-running`). When the instance is lost while it ran an undoable action, nobody can tell whether
the action took effect: everything known is undone, and the tree is held with the action's name
([Held executions → `effect-outcome-unknown`](Held-executions#the-eleven-reasons-and-their-runbooks)).

The wait holds for every queued child, whatever its own workflow does: the tree can take as long to end as a child's
running step. A tree with no undoable action at all waits once up to one lease (30 s) from the stored cancel mark for a
child running on another instance (#1872); past that bound it ends without holding the tree and records one unknown-cost
entry named `child-still-running:<workflow>`.

**What the answer says (#1850).** `app.cancel` never waits longer than `compensationTimeout` for an end: `isUndoPending`
tells whether the tree had ended when it returned.

| The tree when it is cancelled | `app.cancel` returns | `isUndoPending` |
|---|---|---|
| runs, on this instance or another | at once, with the cancel durable | `true` |
| rests at a pause or in a hold, ends within `compensationTimeout` | once it has ended | `false` |
| rests, and its end takes longer | at `compensationTimeout`; the end goes on under the tree's lease | `true` |
| waits in the queue, claimed by no worker | at once; nothing ran | `false` |
| there is none, or it ended another way first (`cancelled: false`) | at once | `false` |

`isUndoPending: true` means **not settled yet**: steps may be in flight and undoes owed. One of them can still fail, or the
tree be held, after the call has answered, and then nothing rejects: the record ends `failed` with
`ExecutionError.CompensationFailed`, a hold is in `app.listHeld`, and the log says `compensation.failed-after-cancel`. So do
not tell a customer that the money is back on this answer: read `app.getExecution` until the execution is over. No second
call is needed. When the instance stops or is lost meanwhile, another one finishes the end.

What a child on another instance still does is named on the execution's record while the undo waits for it:
`(await app.getExecution(executionId))?.owedEffects` gives `[{ name, executionId }]`, on every instance, and `app.listExecutions`
shows it too ([Execution history](Execution-history)). It is a report, a few seconds old at most; it needs
`retention.executionRecords`, and without it the log line `compensation.child-still-running` names the same actions.

The same holds for a queued child that its parent gives up: a branch beside it failed, or the quorum was decided without
it. The join goes on once the child has stopped and its completed actions are undone. A child no worker has claimed yet is
withdrawn at once, and a parent that waits holds no step slot.

Any instance of the application may take the cancel (#360): one that does not run the execution
leaves a cancel request in the shared stores, and the instance that runs it stops it within one
lease renewal (7.5 s, or at its next checkpoint write) the same way; a request made while that
instance is down ends the execution at recovery instead of continuing it
([Several instances → Cancelling from any instance](Several-instances#cancelling-from-any-instance)).

<!-- snippet-context
import type { App } from "@agboss/core";
declare const app: App;
declare const threadId: string;
declare const userId: string;
declare const tenantId: string;
-->

```ts
// e.g. in the API handler of a "Cancel" button
const { cancelled, isUndoPending } = await app.cancel(threadId, { tenantId, ownerId: userId });
// isUndoPending: the undo is still owed; ask again later, do not report a refund yet
```

The caller's own `signal` (`execute(…, { signal })`) aborts the same way; tools and actions see
both as `executionContext.signal` (`deps: [ExecutionContext]`,
[Context and Authorization](Context-And-Authorization)). What a cancelled run already did stays
done: undo it from the caller, or in the next run.

**`app.stop` keeps finished work (#1341).** `app.stop(threadId, { mode? })` ends an execution without starting new undos.
The start of an undo and an accepted stop are ordered on the tree's lease row: a stop accepted before an undo begins keeps
what was finished and skips any `.onError` side path. If a partial undo (a failed step, join or child) had already begun
before the stop, that part is finished — also after a takeover — and `compensations` names only the entries it covered;
an undo that failed or was definitely declined is recorded as failed, and an effect whose outcome is unknown still holds
the execution. Once the undo of the whole tree has begun, `app.stop` is refused with `ExecutionError.AlreadyTerminal`,
except on a held tree (#1763), where it ends the tree and names what the stop cut off. While the tree is stopping,
`app.cancel` still wins and undoes as above.

## Idempotency

Undo actions — and any side effect — must be idempotent: a step interrupted by a crash may run
again. Every step has one key, `executionContext.step.idempotencyKey`
(`${executionId}:${nodeId}:${visitNumber}[:${itemIndex}][:${callId}]`, #280): a tool call's ends
with its call id, every pass of a cycle has its own, and a retry or a resume keeps it. Pass it to
the external API (most payment APIs accept an idempotency key) and duplicates are filtered there.

<!--
```ts file=refund.workflow.ts
import { Action, Workflow, WorkflowFinish, WorkflowStart, onStart, type ActionHandler, type InputOf } from "@agboss/core";
import { Text } from "@agboss/core/dto";
export class PaymentDto {
  @Text({ prompt: "the payment id" })
  paymentId!: string;
}
@WorkflowStart({ name: "refund-workflow-start", description: "A payment to refund", input: PaymentDto })
export class RefundWorkflowStart {}
@WorkflowFinish({ name: "refunded-workflow-finish", description: "Refunded", output: PaymentDto })
export class RefundedWorkflowFinish {}
```
-->

<!-- snippet-context
import { Action, ExecutionContext, Workflow, onStart, type ActionHandler, type InputOf, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { seconds } from "@agboss/core/units";
import { PaymentDto, RefundWorkflowStart, RefundedWorkflowFinish } from "./refund.workflow.js";
// @snippet
@Workflow({ name: "refund-workflow", version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever, flow: [onStart(RefundWorkflowStart).toAction(RefundPaymentAction).toFinish(RefundedWorkflowFinish)] })
export class RefundWorkflow {}
-->

```ts
/** Refunds the payment; safe to run twice: its step's key is the same on a retry or a resume. */
@Action({
  timeout: seconds(30),
  name: "refund-payment-action",
  description: "Refunds the payment",
  effect: "idempotent",
  input: { payment: PaymentDto },
  deps: [ExecutionContext],
})
export class RefundPaymentAction implements ActionHandler<RefundPaymentAction> {
  constructor(private readonly executionContext: ExecutionContext) {}

  async execute(input: InputOf<RefundPaymentAction>): Promise<void> {
    await fetch(`https://payments.example.com/refunds/${input.payment.paymentId}`, {
      method: "POST",
      headers: { "Idempotency-Key": this.executionContext.step.idempotencyKey },
    });
  }
}
```
