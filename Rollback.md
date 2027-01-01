# Rollback — declared compensation

A step that changes the world (reserves stock, charges a card, books a slot) may have to be undone
when a later step fails. The undo is an ordinary `@Action`, and the action that needs it says so:
`@Action({ compensateWith: ReleaseStockAction })` (#339,
[ADR-0020](ADR-0020-Declared-compensation)). Where a path can say what happens after a failure —
an `.onError(ErrorClass, <side path>)` right after the step that throws, or a join's
`.onError(…)` — the side path runs the undo actions itself, newest first, and `agboss check`
proves it does. Where no path can say it, the framework runs them itself: a failed join's finished
branches (#340 PR 2, below); a cancel, an uncaught failure or limit, an aborted child workflow
(#340 PR 3, [below](#an-execution-that-ends-without-a-finish)).

<!--
```ts file=order.components.ts
import { Action, WorkflowFinish, WorkflowStart, type ActionHandler, type InputOf, type OutputOf } from "@agboss/core";
import { Text } from "@agboss/core/dto";
import { seconds } from "@agboss/core/units";

export class OrderRequestDto {
  @Text({ prompt: "the order id" })
  orderId!: string;
}
export class StockReservationDto {
  @Text({ prompt: "the reservation id" })
  reservationId!: string;
}
export class PaymentDto {
  @Text({ prompt: "the payment id" })
  paymentId!: string;
}
export class OrderShippedDto {
  @Text({ prompt: "the tracking number" })
  trackingNumber!: string;
}
export class CarrierError extends Error {}
export class PaymentProviderError extends Error {}
@WorkflowStart({ name: "order-workflow-start", description: "An order to ship", input: OrderRequestDto })
export class OrderWorkflowStart {}
@Action({ name: "release-stock-action", description: "Releases the reserved stock", effect: "idempotent", input: { reservation: StockReservationDto }, timeout: seconds(30) })
export class ReleaseStockAction implements ActionHandler<ReleaseStockAction> {
  async execute(input: InputOf<ReleaseStockAction>): Promise<void> {
    await Promise.resolve(input.reservation.reservationId);
  }
}
@Action({ name: "refund-card-action", description: "Refunds the card", effect: "idempotent", input: { payment: PaymentDto }, timeout: seconds(30) })
export class RefundCardAction implements ActionHandler<RefundCardAction> {
  async execute(input: InputOf<RefundCardAction>): Promise<void> {
    await Promise.resolve(input.payment.paymentId);
  }
}
@Action({ name: "reserve-stock-action", description: "Reserves the stock", effect: "at-least-once", reason: "the warehouse reserves by the step's idempotency key, so a repeat is one reservation", input: { order: OrderRequestDto }, output: StockReservationDto, compensateWith: ReleaseStockAction, timeout: seconds(30) })
export class ReserveStockAction implements ActionHandler<ReserveStockAction> {
  execute(input: InputOf<ReserveStockAction>): Promise<OutputOf<ReserveStockAction>> {
    return Promise.resolve({ reservationId: `reservation-${input.order.orderId}` });
  }
}
@Action({ name: "charge-card-action", description: "Charges the card", effect: "at-least-once", reason: "the card processor deduplicates on the step's idempotency key, so a repeat is one charge", input: { order: OrderRequestDto }, output: PaymentDto, compensateWith: RefundCardAction, timeout: seconds(30) })
export class ChargeCardAction implements ActionHandler<ChargeCardAction> {
  execute(input: InputOf<ChargeCardAction>): Promise<OutputOf<ChargeCardAction>> {
    return Promise.resolve({ paymentId: `payment-${input.order.orderId}` });
  }
}
@Action({ name: "ship-order-action", description: "Hands the order to the carrier", effect: "at-least-once", reason: "the carrier books by the step's idempotency key, so a repeat is one shipment", input: { order: OrderRequestDto }, output: OrderShippedDto, timeout: seconds(30) })
export class ShipOrderAction implements ActionHandler<ShipOrderAction> {
  execute(input: InputOf<ShipOrderAction>): Promise<OutputOf<ShipOrderAction>> {
    return Promise.resolve({ trackingNumber: `track-${input.order.orderId}` });
  }
}
@Action({ name: "notify-finance-team-action", description: "Tells finance a refund failed", effect: "at-least-once", reason: "a duplicate notice to the finance team is acceptable", input: { order: OrderRequestDto }, timeout: seconds(30) })
export class NotifyFinanceTeamAction implements ActionHandler<NotifyFinanceTeamAction> {
  async execute(input: InputOf<NotifyFinanceTeamAction>): Promise<void> {
    await Promise.resolve(input.order.orderId);
  }
}
@WorkflowFinish({ name: "order-failed-workflow-finish", description: "The order could not be shipped", output: OrderRequestDto })
export class OrderFailedWorkflowFinish {}
@WorkflowFinish({ name: "order-workflow-finish", description: "The shipped order", output: OrderShippedDto })
export class OrderWorkflowFinish {}
```
-->

## The pattern

<!-- snippet-context
import { Ttl } from "@agboss/core";
import { Workflow, onAction, onStart, toAction } from "@agboss/core";
import { CarrierError, ChargeCardAction, NotifyFinanceTeamAction, OrderFailedWorkflowFinish, OrderRequestDto, OrderShippedDto, OrderWorkflowFinish, OrderWorkflowStart, PaymentDto, PaymentProviderError, RefundCardAction, ReleaseStockAction, ReserveStockAction, ShipOrderAction, StockReservationDto } from "./order.components.js";
import { days } from "@agboss/core/units";
-->

```ts
// ReserveStockAction { compensateWith: ReleaseStockAction }, ChargeCardAction { compensateWith: RefundCardAction }
@Workflow({
  name: "order-workflow",
  version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(OrderWorkflowStart)
      .toAction(ReserveStockAction)
      .toAction(ChargeCardAction)
      .toAction(ShipOrderAction)
      .onError(
        CarrierError, // the carrier failed: undo what was done, newest first — checked
        toAction(RefundCardAction) // side effects without output: no .returns
          .onError(
            PaymentProviderError, // the refund failed: a person takes over; the stock still goes back
            toAction(NotifyFinanceTeamAction)
              .toAction(ReleaseStockAction),
          )
          .toAction(ReleaseStockAction),
      )
      .toFinish(OrderWorkflowFinish), // a finish commits what is still open

    onAction(ReleaseStockAction) // reached from two places: its own path
      .toFinish(OrderFailedWorkflowFinish),
  ],
})
export class OrderWorkflow {}
```

## How `.onError` behaves

- It stands **right after the step that throws** (an agent, an action, a router), before that
  step's `.returns(…)`, or right after the source of an own path
  (`agent(X).onError(E, …).returns(oneOf(…)).switch(…)`). It catches that step's own failure only, never the next
  step's; the main path continues after it.
- A step may have several; the most specific class wins, matched by class through the error's
  cause chain — a subclass is caught by its parent's handler, and so is an error caused by it
  (`StepError.Action` wraps what an action throws, the original in `cause`). Two handlers for one
  class on one step fail assembly (`[flow.duplicate-error-handler]`). Without a handler the
  execution fails.
- The side path is a path like any other: `toAction(…)` / `toAgent(…)` continued to a finish, or
  `toFinish(F)` alone; it may have its own `.onError(…)` for a failed undo.
- **What the failed step did before it failed stays done.** An agent whose tool made a payment and that then fails — at its next
  model call, a limit, a check — leads to the side path with the payment made. A side path that does the same work another way
  must not pay again: make both calls through `Idempotency` with the same `name` and business `key` (the order's id; without a `key` an
  effect is one per step, so the two would differ — [Several instances](Several-instances)), or have the side path look first whether it is done.
- The failure is a plain record in state (`lastError`: its codes, message, the failed node), so a
  handler holds after a resume. The visited path shows the failed step before the side path.
- Limits are errors too: `.onError(LimitError.Visits, …)` after a node with `maxVisits`,
  `.onError(LimitError, …)` for any limit.

## What `agboss check` proves

- `compensateWith` and `committedBy` name `@Action` classes — an undo is code, never a model call
  (`[action.compensator-not-an-action]`, `[action.committer-not-an-action]`); an action does not
  undo itself, nor does it name itself or its undo action in `committedBy` (`[action.self-compensation]`), and an undo action is not undone
  (`[action.compensator-compensates]`, no chains).
- An undo is declared `effect: "idempotent"` (#1459): a rollback runs again after a takeover, so its
  write goes through `Idempotency` (`[effect.undo-not-idempotent]`), and an action that is
  `effect: "read-only"` has nothing to undo (`[effect.read-only-with-undo]`).
- The undo reads only what the path holds **right after** its action — what reached the action and
  what it returned, on every path (`[action.invalid-compensator-input]`): `ReleaseStockAction`
  reads the `StockReservationDto` its action returned. For a branch of a launch (`.inParallel(…)`
  or `.forEachItem(…)`), that is what the launch gave the branch (and its item, for `.forEachItem(…)`)
  plus what the action returned — never a sibling branch's output or what the join writes. On a
  `.join().onError(…)` side path (including an inner launch branch there), a non-list output from
  the failed join may be missing, so a required undo input reading it is refused — declare
  `optional(…)` on the undo's field instead.
- A side path entered after an undoable action succeeded — `.onError` of a later step, or
  the join's `.onError` of a later launch — reaches a finish only through its undo action
  (`[flow.uncompensated-action]`), and runs several undo actions newest first
  (`[flow.compensation-out-of-order]`). An undo whose own `.onError` takes over still counts as run.
  A failed join's side path owes what was open before the launch; the launch's finished branches are
  undone by the framework (#340).
- `committedBy: ConfirmOfferAction` — once it succeeds, nothing undoes the action any more: a side
  path after it owes nothing for it. Every path from the action then runs the committer or the undo
  before a finish (`[flow.uncommitted-action]`, an error — leave `committedBy` out and a finish
  commits it); a committer no path from the action reaches is an error
  (`[flow.committer-unreachable]`, a warning before 0.1.2: S6 rests on it). `committedBy` without
  `compensateWith` has no effect — nothing undoes the action, so nothing commits it — and is an
  error (`[action.committer-without-compensator]`): add `compensateWith`, or remove `committedBy`.

Without `RefundCardAction` on the side path above, the check names it:

```
[flow.uncompensated-action] order-workflow: the .onError(CarrierError, …) side path after
ship-order-action reaches order-failed-workflow-finish without refund-card-action (compensates
charge-card-action); add it to the side path, or commit the action before it
```

### A booking that can be open several times

Each run of an undoable action opens a record of its own, and one visit of its undo action closes the newest only. So a side
path that runs the undo once does not undo an action that ran in a loop, for each item of a list, or as copies in
`.inParallel`. The check refuses such a flow (#1756):

```
[flow.uncompensated-action] trip-workflow: the .onError(StepError, …) side path after pay-action can reach
failed-workflow-finish with a run of book-action still open — book-action can be open several times, and one visit of
undo-action undoes only the newest. Run book-action in a child workflow of its own, or leave out this .onError: the
framework then undoes every run. In a loop, committedBy before the next run also works
```

| Way out | What you get | Price |
| - | - | - |
| Leave out this `.onError` | The framework undoes every run, newest first | The execution fails with the error; it does not end in the side path's finish |
| A child workflow for each booking | The framework undoes every booking before the side path starts; the side path keeps its finish, without the undo action | One workflow more; not for a side path that tries again with the bookings kept |
| `committedBy`, before the next run | A loop goes on with nothing open | A committed booking is never undone. In a loop only: no path leaves a launched branch, so its committer is `[flow.committer-unreachable]` |

Refused as well, although it can be right in your other system:

| Flow | Why | Way out |
| - | - | - |
| One undo action that cancels **all** bookings with one call, after an action that ran several times | The runtime closes one record for each visit of the undo action; the other runs keep an open record, and nobody can see that they are cancelled | Book all of them in **one** action, whose undo cancels them all. Or let the undo cancel one booking, and leave out this `.onError`: the framework runs it once for each |
| A side path that undoes in a router loop | The router may leave the loop too early | Leave out this `.onError`, or a child workflow for each booking |

A flow in which so many actions share one undo action that the check cannot walk their combinations is refused with
`[flow.analysis-too-large]`; see [Cancellation and idempotency](Saga-And-Cancellation#a-flow-too-large-to-check).

`agboss describe` prints each undoable action (`--json`: its node's `action`,
[CLI](CLI#the-declarative-snapshot-268)):

```
actions
  charge-card-action  compensateWith refund-card-action
  reserve-stock-action  compensateWith release-stock-action
```

`examples/flow-patterns/src/hiring/` sends an offer this way: two undoable steps, both
`committedBy: ConfirmOfferAction`, and a letter whose failure undoes them.

## Records: what is open, committed, undone (#340)

At run time every undoable action that succeeds opens a record in the execution's state (the
`compensations` channel, checkpointed with it, and mirrored in process at once): its step and key,
its undo action, its committer, and a snapshot of what its undo reads — the undo's input fields as
the scope held them right after the action. A parallel branch's record opens when the branch ends.
A record is closed by

- its **committer** succeeding (`committedBy`): nothing undoes it any more;
- a **finish** of the root, for a record without `committedBy` (with one, the rules close it first); a child
  workflow's finish commits nothing: the child's open records move up to its parent, whose finish commits them and whose
  failure undoes them ([Workflow as a step](Workflow-as-a-step));
- its **undo action on a side path** — it closes the open record whose step had the values the undo action reads, the newest of
  several:
  `CompensationReason.SidePath`, `CompensationStatus.Compensated`, or `Failed` (with its error) when
  the undo's own `.onError` took its failure. That undo keeps its own visit's key. A visit of it
  that a limit held back before it ran — the budget exhausted on the main path, [FinOps](FinOps) —
  did not try the undo: when its `.onError` takes the error, the record is undone at once as an
  automatic undo is (#675: its own frame, the key `<step key>:compensation`, no budget check, marked
  done), `SidePath` and `Compensated`, or `Failed` only with the undo's own error.

`result.compensations` (and `result.record.compensations`) list the undo actions that ran, in the
order they ended — `CompensationRecord { compensated, compensator, reason, status, error?,
startedAt, endedAt }`; a run that undid nothing has `[]`. Tests: `toHaveCompensated(Action, { by,
reason?, status? })` ([Testing](Testing)).

## An effect another execution made is not undone (#1621)

A business key gives a step what another execution did under it: `runOnce` and `sendOnce` of `Idempotency` answer with
that one's result (`replayedFrom` names its step), and nothing is sent again. The payment is then the other execution's,
which may have shipped the order and stands by it. An undo of this execution would take it back. So the framework notes, for
every call of an undoable action, who made its effect, and an undo follows from that, in a plain execution, in a child
beside another one and in a fork alike:

| The effects of the step                                                              | When its execution fails or is cancelled                                                                                                                                                                     |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| All its own: sent or written now, or before a crash and replayed from its own record | The undo action runs, once                                                                                                                                                                                   |
| All made by other executions                                                         | Nothing to undo, and nothing is held: the undo action is skipped, and `result.compensations` says so (`status: skipped`, `skipped.others` names whose the effects are)                                       |
| Its own beside another execution's                                                   | The undo action would undo both, so it does not run. Every other step is undone, then the execution is held with `effect-outcome-unknown`; the hold names the step, its own effects and whose the others are |
| The record does not say who made one                                                 | As the row above                                                                                                                                                                                             |

- Who made an outbound call is who sent its **last** attempt. When an execution was declined and yours sent the next
  attempt, the payment is yours. When yours sent again relying on the other system's replay of the key
  (`NotSentTrust.KeyReplay`) after an attempt of another execution, nobody can say whose request was carried out: not known.
- A record does not say who made its last attempt when a node of 0.1.3 or older sent it after an earlier attempt, and a
  `runOnce` row does not when a version before 0.1.1 wrote it. That matters only when the execution fails.
- A held execution goes on when a person has undone the step's own effect by hand and lifted the hold
  ([Held executions](Held-executions#the-eleven-reasons-and-their-runbooks)). No undo action runs after that.
- **An undo action on a side path** (`.onError(NoStockError, toAction(Refund)…)`) follows the same rule. When every effect it
  would undo is another execution's, the node is skipped and the flow goes on along its next edge; the step's record says so in
  `undoSkipped` (the step it would have undone, and whose the effects are), and the log has `compensation.undo-skipped`. With an
  effect of its own beside, or an unknown maker, the execution is held at that node; when the hold is lifted, the node is skipped.
  - It is judged by the step whose values the undo action reads, also when that step failed after its effect. In a loop over
    orders, a payment of an earlier order does not decide. When a step between wrote the values anew, all open steps the action
    undoes count.
  - It undoes one charge a visit: of two instalments of one order the newest one, and its next visit the one before.
  - A skipped undo stays skipped when the node is visited again. One a limit held back undoes the same charge it would have undone
    by running, or none.
  - A branch of a join that failed after its charge counts as well, when the join's side path undoes it.
  - A skipped undo has no output. A later node with an `optional` slot for it gets `undefined`. When a later node requires it, the
    execution is held at the undo action, before anything after it runs (`required-input-missing`). Make the slot `optional`.
- **One payment per step.** Keep one effect to an action, and this never holds: a charge under a business key in one action, its fee or
  its label in another.
- The framework sees what goes through `Idempotency` only. An action that takes a replayed payment from it and writes
  something else past it, with the step's own key, say, looks as if all were the other execution's: that write is not
  undone. Send it through `Idempotency` as well.

## One effect is undone once, and never while another execution relies on it (#1621)

A business key can give one effect to several: to another execution, to two steps of one execution, to one step in a loop. So
right before an undo action runs, the framework asks the record of each effect of the step under a business key, in one
transaction of its store: is it still ours, does anybody rely on it, has an undo of it begun already?

| What the record says                                                                              | The undo action                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Nobody else has it                                                                                | Runs. The record is marked first: from now on nobody is given the effect                                                                                                                                       |
| Another execution was given it | Does not run. Every other step is undone, then the execution is held with `effect-outcome-unknown`; `reliedOn` names the executions |
| Another step of this execution made it: this one was only given it again | Is skipped, nothing is held: `result.compensations` has a record with the status `skipped`, and its `skipped.otherSteps` names the step that made it, whose undo is the one for it |
| Another step of this execution made it and succeeded, and its action has no `compensateWith` | Is skipped too, also when the whole execution fails: the effect stands, and `skipped.otherSteps` names the step that made it |
| Another step of this execution made it, and nothing says how that step ended | Does not run, held: `otherSteps` names that step. A person looks whether its work stands |
| The same, and this step has an effect of its own beside it | Does not run. The execution is held, and the hold names the own effect and the step that made the other one |
| A later step of this execution was given it and still stands, while only a part is undone | Does not run, held: `reliedOn` names the effect and the visits that have it |
| It is gone: its `ttl` was over                                                                    | Does not run: nobody can say who was given the effect. The execution is held, and `expired` names it                                                                                                           |
| The call is still `pending`                                                                       | Does not run, held: nobody can say whether it took effect                                                                                                                                                      |

**What is guaranteed when both happen at once** — execution B asks with the key while A's undo begins: the store writes one
after the other. Either B is given the effect and A's undo does not run, or the undo begins and B is refused with
`IdempotencyError.EffectUndone` (`idempotency.effect-undone`) before anything is sent. B is never given a payment that is
refunded.

- **Put `compensateWith` on the action that makes the payment.** An undo action on a later step that is only given the payment again
  never refunds it: not when a join fails, not in a parent after its child has finished, not when the whole execution fails. Only when the
  paying step itself failed does the payment belong to the first later step that was given it.
- An agent whose tool paid counts as the step that made the payment. When the agent paused after that call, for an approval, say,
  nothing says so any more once it is resumed, on the same instance or another one: an undo of a later step that was given the payment
  does not run, and the execution is held for a person.
- **Inside one execution an effect belongs to the visit that made it**: the step, which time it ran in a
  loop, and which item of a list it was launched for. When that visit
  failed after the effect, it belongs to the first later one that was given it. Its undo is the only one that runs, whatever undo
  actions the others have.
- **No other step makes up for an undo that failed.** When the one undo that may run fails, or nobody knows how it ended, the
  steps that got the same effect do not try theirs: the execution ends with `execution.compensation-failed` (or is held, as the undo
  action's own `onUnknown` says). A person has to look whether the money went back.
- **After an undo has begun, its key is used up**, for every execution, the one that made the effect too, and for good: whether
  the undo went through, failed, or a person was asked instead. An execution that was given the effect **before** may ask again
  and gets it; that is what the payment stays for.
- **A new attempt after a refund needs a new business key.** Make it from what makes the attempt a new one:
  `charge:order-42:attempt-2`, with the attempt's number kept with the order — not a time or a random value, which would be new
  after a crash as well and charge twice. A later payment for the order, after its first one was undone, needs a new key too,
  also when the first call was declined and its step undone.
- A payment that was kept because another execution relies on it keeps its key as well: a new execution of that order is refused
  under it, and needs a key of its own once a person has decided.
- **A marked record never expires.** When its `ttl` is over its request and its result are removed, the key's digest and the
  mark stay. Erasing a person's data removes what is left, as for every record ([Data retention and erasure](ADR-0037-Erasure-is-a-two-phase-fence-on-the-tree-fence-row)).
- **The `ttl` of an effect whose action has a `compensateWith` must be longer than the longest run, its pauses included**, or
  `Ttl.Forever`. Otherwise the record is gone when the undo asks, and the execution is held.
- When the whole tree ends (its root fails or is cancelled), an execution of the same tree that was given the effect ends with
  it: it does not keep the undo from running. When only a part is undone (a failed join, one child, a side path), it does. The same
  goes for the steps of one execution: its end undoes the effect once, whoever of them was given it; a part of it does not while a step
  outside that part has the effect.
- A record names ten executions that were given the effect, and ten visits of its own execution, and counts what it gave beyond
  them: the hold then says "up to N more executions" or "visits" (one that asked twice counts twice).
- Effects without a business key are the step's alone: nobody else is given them, and nothing is asked.

## A failed join undoes its finished branches

A join that fails drops its branches' values: a join's `.onError` side path cannot undo a finished
sibling. So before that side path runs — or the branch's error fails the execution — the framework
undoes the launch's finished undoable branches itself (`CompensationReason.JoinFailed`), newest
first. It first awaits the launch's branches whose bodies still run, up to `compensationTimeout`;
one that returns meanwhile is undone too.

A child workflow the failure cut short undoes its own actions. When one of those undos fails, the join fails with
`ExecutionError.CompensationFailed`, which no `.onError` takes: the flow does not go on past a step that may not be undone (#1860).
A quorum that is reached without the child does the same.

<!--
```ts file=trip.components.ts
import { Action, WorkflowFinish, WorkflowStart, type ActionHandler, type InputOf, type OutputOf } from "@agboss/core";
import { Text } from "@agboss/core/dto";
import { seconds } from "@agboss/core/units";

export class TripRequestDto {
  @Text({ prompt: "where the trip goes" })
  destination!: string;
}
export class FlightBookingDto {
  @Text({ prompt: "the flight booking's id" })
  bookingId!: string;
}
export class HotelBookingDto {
  @Text({ prompt: "the hotel booking's id" })
  bookingId!: string;
}
export class TripBookedDto {
  @Text({ prompt: "both ids" })
  summary!: string;
}
export class BookingFailedError extends Error {}
@WorkflowStart({ name: "trip-workflow-start", description: "A trip to book", input: TripRequestDto })
export class TripWorkflowStart {}
@Action({ name: "cancel-flight-action", description: "Cancels the flight", effect: "idempotent", input: { flight: FlightBookingDto }, timeout: seconds(30) })
export class CancelFlightAction implements ActionHandler<CancelFlightAction> {
  async execute(input: InputOf<CancelFlightAction>): Promise<void> {
    await Promise.resolve(input.flight.bookingId);
  }
}
@Action({ name: "cancel-hotel-action", description: "Cancels the hotel", effect: "idempotent", input: { hotel: HotelBookingDto }, timeout: seconds(30) })
export class CancelHotelAction implements ActionHandler<CancelHotelAction> {
  async execute(input: InputOf<CancelHotelAction>): Promise<void> {
    await Promise.resolve(input.hotel.bookingId);
  }
}
@Action({ name: "book-flight-action", description: "Books the flight", effect: "at-least-once", reason: "the airline books by the step's idempotency key, so a repeat is one booking", input: { request: TripRequestDto }, output: FlightBookingDto, compensateWith: CancelFlightAction, timeout: seconds(30) })
export class BookFlightAction implements ActionHandler<BookFlightAction> {
  execute(input: InputOf<BookFlightAction>): Promise<OutputOf<BookFlightAction>> {
    return Promise.resolve({ bookingId: `flight-${input.request.destination}` });
  }
}
@Action({ name: "book-hotel-action", description: "Books the hotel", effect: "at-least-once", reason: "the hotel books by the step's idempotency key, so a repeat is one booking", input: { request: TripRequestDto }, output: HotelBookingDto, compensateWith: CancelHotelAction, timeout: seconds(30) })
export class BookHotelAction implements ActionHandler<BookHotelAction> {
  execute(input: InputOf<BookHotelAction>): Promise<OutputOf<BookHotelAction>> {
    return Promise.resolve({ bookingId: `hotel-${input.request.destination}` });
  }
}
@WorkflowFinish({ name: "trip-not-booked-workflow-finish", description: "Not booked", output: TripRequestDto })
export class TripNotBookedWorkflowFinish {}
@Action({ name: "summarise-trip-action", description: "Writes both ids down", effect: "read-only", input: { flight: FlightBookingDto, hotel: HotelBookingDto }, output: TripBookedDto, timeout: seconds(30) })
export class SummariseTripAction implements ActionHandler<SummariseTripAction> {
  execute(input: InputOf<SummariseTripAction>): Promise<OutputOf<SummariseTripAction>> {
    return Promise.resolve({ summary: `${input.flight.bookingId} + ${input.hotel.bookingId}` });
  }
}
@WorkflowFinish({ name: "trip-booked-workflow-finish", description: "Booked", output: TripBookedDto })
export class TripBookedWorkflowFinish {}
```
-->

<!-- snippet-context
import { Ttl } from "@agboss/core";
import { toAction } from "@agboss/core";
import { Workflow, onStart, toFinish } from "@agboss/core";
import { BookFlightAction, BookHotelAction, BookingFailedError, FlightBookingDto, HotelBookingDto, SummariseTripAction, TripBookedWorkflowFinish, TripNotBookedWorkflowFinish, TripRequestDto, TripWorkflowStart } from "./trip.components.js";
import { days } from "@agboss/core/units";
-->

```ts
// BookFlightAction { compensateWith: CancelFlightAction }, BookHotelAction { compensateWith: CancelHotelAction };
// neither has committedBy: the finish commits
@Workflow({
  name: "trip-workflow",
  version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(TripWorkflowStart)
      .inParallel([toAction(BookFlightAction), toAction(BookHotelAction)])
      .join()
      .onError(
        BookingFailedError, // the hotel failed: the finished flight is cancelled before this path runs
        toFinish(TripNotBookedWorkflowFinish),
      )
      .toAction(SummariseTripAction)
      .toFinish(TripBookedWorkflowFinish),
  ],
})
export class TripWorkflow {}
```

Each automatic undo runs in a frame of its own: its step is the undo action's, its
`executionContext.step.idempotencyKey` is the undone step's key + `:compensation`
(`execution-1:book-flight-action:1:compensation` — a second run of the same undo carries the same
key), `step.compensates` is the step it undoes, and its `executionContext.signal` is a clean-up
signal — not the execution's: it aborts after `@Application({ executionLimits: { compensationTimeout } })` (default
`seconds(15)`, [App](App)), when the instance loses the tree's lease or stops. It takes no tree or
instance slot and no budget refuses it; what its services cost (`SpendRecorder`) is the execution's
spend under `action:<undo name>` ([FinOps](FinOps)). `onCompensationStart` / `onCompensationEnd`
report each one ([Observability](Observability)).

An undo that fails does not stop the others; then the execution fails with
`ExecutionError.CompensationFailed` (`execution.compensation-failed`): `failures` are the undo actions that threw,
`cause` the branch's error — `toFailWith(BookingFailedError)` still matches through it. No
`.onError` takes it (after a launch, on its join). `agboss describe` marks a launched undoable action:

```
actions
  book-flight-action  compensateWith cancel-flight-action  (on a failed join: automatic)
```

`examples/flow-patterns/src/travel/` books a trip this way.

## An execution that ends without a finish

An execution that stops before a finish — an uncaught step failure, an uncaught limit
(`LimitError.Budget`, `LimitError.Steps`, `LimitError.Visits`), `app.cancel`, a
sibling branch's failure — undoes its open undoable actions, newest first,
before it ends (#340 PR 3): `CompensationReason.ExecutionFailed` for a failure or a limit,
`ExecutionCancelled` for a cancel or a sibling branch's failure (an uncaught failure of one branch of an `inParallel` cancels the branches still running, undoes the finished ones' open undo records and fails its `join`; `.joinQuorum({ min, … })` keeps waiting while `min` is still reachable). Each undo runs as a failed join's does
(above): its own frame and key, the clean-up signal, no slot, no budget check. Where it happens:

- **A child workflow** undoes its own actions in its parent's step, before its error reaches the
  parent ([Workflow as a step](Workflow-as-a-step)). What a finished child left open is its parent's: a later failure of the
  parent undoes it, before a side path of the parent starts.
- **A root** is undone by the instance that holds its lease, after its pass fails and before its
  record is failed, its keys are removed and `onExecutionError` is observed (whose `compensations`
  lists what ran, [Observability](Observability#automatic-undo)) — the actions of a paused child of
  it too, read from its checkpoint. The record is written **after** the undo (#340 S7): while it
  runs the root stays `running`, then its status and error are final (`ExecutionError.CompensationFailed`
  included).
- **A root that had reached its finish** ends without it when a cancel was accepted before the finish was
  recorded, or when an undo below it failed (#1850). What the finish had kept is undone then, like the rest;
  what a `committedBy` action committed stays.
- **`app.cancel` of a paused tree** takes its lease, withdraws its pauses (their channels are told,
  #337), undoes, and only then returns `{ cancelled: true }`
  ([Cancellation](Saga-And-Cancellation#global-cancellation)); a cancel from another instance
  (#360) of a running tree returns once it is recorded, and the holder undoes it.

LangGraph rejects an aborted pass before the step bodies still running return, and their writes
never reach the checkpoint, so the undo reads the records from the checkpoint (pending writes
applied) and from the instance's own registry, which every record reaches the moment its step
writes it. It first awaits the tree's running step bodies — children still undoing among them —
up to `compensationTimeout`: an action that returns meanwhile is undone too; one still running then
is logged (`compensation.step-still-running`) and, if it returns later, undone at once, in process
(its key `<step key>:compensation` makes a second run safe; a failure then is logged,
`compensation.late-undo-failed`). The undo's service spend goes to the ledger at once
([FinOps](FinOps)).

A failing undo does not stop the others; then the execution fails with `ExecutionError.CompensationFailed`,
its `cause` the original error (`toFailWith(StepError)` still matches through it).
`ExecutionError.CompensationFailed` passes a child's boundary as it is — never wrapped in
`StepError.Child`, like a cancel or an exhausted budget — so no `.onError` of the parent
takes it, and the parent, getting it uncaught, undoes its own open actions too. A cancel whose undo
failed still cancels the tree, but `app.cancel` of a paused tree **rejects** with the
`ExecutionError.CompensationFailed` (its `cause` the `ExecutionCancelledError`), and a running tree's holder's
`execute` / `resume` rejects with it (#340 S7) — also when the undo that failed was a child's own, in this process or on another
instance (#1860): `failures` names every failed undo of the tree once, whoever ran it.

An undo's calls are an action's: an `Idempotency.sendOnce` in it is stored masked by the PII policies of the workflow the undo
belongs to (#1860). A child's undo stands in its tree wherever it runs: `executionContext.root`, `parent` and `depth` are the
child's, and its calls are listed with the root's.
The record of such a call, and of an `Idempotency.runOnce`, belongs to its step, not to the instance that made it (#1868): when an undo that
a queued child's instance began is finished by the root's, the refund already answered is replayed, one sent without an answer is
reconciled or refused as unreconciled, and one still being sent is waited for, up to the undo's own timeout. None is sent blindly again.

**Durable (#340 PR 4).** An undo that an instance's stop, crash or lost lease interrupts is finished
by the instance that takes the tree over: before a root's undo starts the reserved tree key
`@agboss/unwinding` (`{ reason, cause }`) is written, and `@agboss/compensated/<compensationKey>`
after each undo that succeeds (a child's own undo marks `@agboss/unwinding:<childExecutionId>`).
Recovery finds the root still `running`, runs the remaining undos on its checkpoint state — the ones
marked done skipped — and ends it failed with the recorded reason, without a pass; a child
re-entered mid-undo finishes its own before any step and raises its error again
([Several instances → An undo interrupted mid-way](Several-instances#an-undo-interrupted-mid-way)).
A failed undo is not marked: the next holder runs it again (its key `<step key>:compensation`
makes that safe).

**An undo that cannot go on is held (#1763).** An undo action that needs a stored `Idempotency.sendOnce` call nothing can
read (the PII secret is lost, the row is damaged) has not failed: sending the call again could pay twice, and going on
could leave a side effect nobody knows of. The tree is **held** as any other
([Pauses](Pauses)): `app.listHeld` shows it, its thread is `held`, no sweep repeats the undo, and `app.cancel` rejects
with `ExecutionError.HoldUndoBlocked`. Restore the secret or the row, then `app.liftHold` or `app.cancel` again: the
undo goes on from where it stopped, the undos done are not repeated. When the call is lost for good, `app.stop` ends the
tree — also after a cancel — and undoes nothing more: `compensations` of its record lists each step left undone with
`CompensationStatus.Failed` and the error code `execution.hold-undo-blocked`, for a person to settle by hand.
The undo of a step a cancel cut off is kept with the hold; when the database refuses that write the tree is held all the same,
and the log says `execution.undo-not-kept` with the actions to check by hand.

An undo action whose required input the checkpoint does not hold is held in the same way (`required-input-missing`; a tree the
look at the builds held first keeps `no-compatible-build`) and never run without it (#1757). `ExecutionError.HoldUndoBlocked` says
which of two cases it is:

- The checkpoint holds the input, a list of several classes, under a name another locale sorted
  ([ADR-0043](ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots)): lift the hold and cancel on an instance of the
  release that started the execution, under its locale.
- The checkpoint does not hold it, as when 0.1.3 ran an action that gives a list as a branch of a launch: a lifted hold comes back.
  Check by hand what the action did, then `app.stop` the execution. Do not cancel it on 0.1.3, which runs the undo without its input.

```ts no-check: the send-offer example's test (examples/flow-patterns/tests/hiring/workflows/send-offer/send-offer.workflow.test.ts), shown here as the case it proves
test("a cancel while paused: the pause is withdrawn, both undone, then cancelled", async ({ app, mockModel, mockService }) => {
  mockService(AtsClientService).registerOffer.mockResolvedValue("offer-7");
  mockService(HrCalendarService).bookSlot.mockResolvedValue("slot-3");
  mockModel(OfferLetterAgent).thenReturn(replyWith(OfferLetterDto, { text: "Dear Ada…" }));
  mockModel(OfferSenderAgent).thenReturn(callTool(SendOfferLetterTool, { text: "Dear Ada…" }));
  const paused = await app.execute(SendOfferWorkflowStart, REQUEST, { threadId: "t-1" });

  const cancel = await app.cancel(paused.threadId); // waits for the undo, each bounded by compensationTimeout

  expect(cancel).toEqual({ cancelled: true });
  expect(mockService(HrCalendarService).releaseSlot.mock.calls).toHaveLength(1);
  expect(mockService(AtsClientService).withdrawOffer.mock.calls).toHaveLength(1);
});
```

## Explicit where a path can say it, automatic where none can

A side path is where a failure is handled: writing the undo there keeps it reviewed, typed (the
undo reads what its action returned) and tested like the rest of the flow, and the declaration
lets `agboss check` prove no side path forgets it. Some stops have no path to write: a cancel, an
uncaught step failure or limit, an aborted child workflow, and the finished branches of a failed
join, whose values never reach the side path. There — and only there — the framework runs the open
actions' undo actions itself, newest first, each with its own idempotency key and a bounded
clean-up signal; a failing undo does not stop the others, and the execution fails with
`ExecutionError.CompensationFailed`. A failed join's undo came with #340 PR 2, the undo of an execution that
ends without a finish — a cancel, an uncaught failure or limit, an aborted child — with #340 PR 3
([above](#an-execution-that-ends-without-a-finish)), and finishing an undo a stop, a crash or a
lost lease interrupted with #340 PR 4.

**Standalone executable proofs:** [`04-travel-booking-saga`](https://github.com/agbossjs/agboss-examples/tree/main/04-travel-booking-saga) and [`02-path-scope-proof`](https://github.com/agbossjs/agboss-examples/tree/main/02-path-scope-proof) (`04-uncompensated-action`) in [`agbossjs/agboss-examples`](https://github.com/agbossjs/agboss-examples) — see [Example](Example#how-the-8-standalone-verified-applications-work-agbossjsagboss-examples).
