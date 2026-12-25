import {
  Action,
  Arbiter,
  Arbitrate,
  DecidedBy,
  ExecutionContext,
  Idempotency,
  Router,
  StepError,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { days, seconds } from "../../../src/units/index.js";
import { onAction, onStart, toAction, toFinish, toWorkflow } from "../../helpers/flow.js";
import {
  CountAction,
  done,
  FirstAction,
  JamError,
  LookAction,
  NoStockError,
  PayOrderDto,
  RefundAction,
  SecondAction,
  ShipAction,
  shop,
  VoidAction,
  VoidedAction,
} from "./undone-effects.workflow.js";

/** Flows whose refund stands on a side path, and joins whose branches got the payment of a step before them (#1621). */

/** How often the first step and the refund run; whether the last branch waits for its instance to stop, and how often it did. */
const fresh = () => ({ charges: 1, refunds: 1, isJamHeld: false, held: 0 });
export const rounds = fresh();
export const resetRounds = (): void => {
  Object.assign(rounds, fresh());
};

const lasting = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;
const startOf = (name: string): ReturnType<typeof WorkflowStart> =>
  WorkflowStart({ name: `${name}-start`, description: "An order", input: PayOrderDto });
const finishOf = (name: string): ReturnType<typeof WorkflowFinish> =>
  WorkflowFinish({ name: `${name}-finish`, description: "Done", output: PayOrderDto });

const again = {
  description: "Once more, or on",
  decidedBy: DecidedBy.Code,
  timeout: seconds(30),
  maxVisits: 9,
  input: { order: PayOrderDto },
  deps: [ExecutionContext],
} as const;

@Router({ ...again, name: "owner-charge-router", routes: [FirstAction, ShipAction] })
class ChargeRouter {
  constructor(private readonly context: ExecutionContext) {}
  route(): unknown {
    return this.context.step.visitNumber < rounds.charges ? FirstAction : ShipAction;
  }
}

@Router({ ...again, name: "owner-refund-router", routes: [RefundAction, LookAction] })
class RefundRouter {
  constructor(private readonly context: ExecutionContext) {}
  route(): unknown {
    return this.context.step.visitNumber < rounds.refunds ? RefundAction : LookAction;
  }
}

/** Charges once, fails to ship, and refunds `rounds.refunds` times on the side path. */
@startOf("owner-rounds-workflow")
export class RoundsStart {}
@finishOf("owner-rounds-workflow")
class RoundsFinish {}
@Workflow({
  ...lasting,
  name: "owner-rounds-workflow",
  flow: [
    onStart(RoundsStart)
      .toAction(FirstAction)
      .toAction(ShipAction)
      .onError(NoStockError, toAction(RefundAction))
      .toFinish(RoundsFinish),
    onAction(RefundAction)
      .toRouter(RefundRouter)
      .onRoute(toAction(RefundAction))
      .onRoute(toAction(LookAction)
        .toFinish(RoundsFinish)),
  ],
})
class RoundsWorkflow {}

/** Charges `rounds.charges` times in a loop and fails to ship; the framework unwinds every visit (#1756). */
@startOf("owner-loop-charges-workflow")
export class LoopChargesStart {}
@finishOf("owner-loop-charges-workflow")
class LoopChargesFinish {}
@Workflow({
  ...lasting,
  name: "owner-loop-charges-workflow",
  flow: [
    onStart(LoopChargesStart)
      .toAction(FirstAction),
    onAction(FirstAction)
      .toRouter(ChargeRouter)
      .onRoute(toAction(FirstAction))
      .onRoute(toAction(ShipAction)
        .toFinish(LoopChargesFinish)),
  ],
})
class LoopChargesWorkflow {}

/** Does what the order says second; it declares no undo, so it stands. */
@Action({
  name: "owner-receipt-action",
  description: "Prints the receipt of the payment",
  effect: "idempotent",
  timeout: seconds(60),
  input: { order: PayOrderDto },
  deps: [Idempotency, ExecutionContext],
})
class ReceiptAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  execute({ order }: { order: Tracked<PayOrderDto> }): Promise<void> {
    return done(order.second, order, this.idempotency, this.context);
  }
}

/** The second step got the first one's payment and stands; the side path undoes the first one. */
@startOf("owner-standing-workflow")
export class StandingStart {}
@finishOf("owner-standing-workflow")
class StandingFinish {}
@Workflow({
  ...lasting,
  name: "owner-standing-workflow",
  flow: [
    onStart(StandingStart)
      .toAction(FirstAction)
      .toAction(ReceiptAction)
      .toAction(ShipAction)
      .onError(NoStockError, toAction(RefundAction)
        .toAction(LookAction)
        .toFinish(StandingFinish))
      .toFinish(StandingFinish),
  ],
})
class StandingWorkflow {}

/** The second step got the first one's payment and has another undo; the side path runs both, the last one first. */
@startOf("owner-ordered-workflow")
export class OrderedStart {}
@finishOf("owner-ordered-workflow")
class OrderedFinish {}
@Workflow({
  ...lasting,
  name: "owner-ordered-workflow",
  flow: [
    onStart(OrderedStart)
      .toAction(FirstAction)
      .toAction(VoidedAction)
      .toAction(ShipAction)
      .onError(
        NoStockError,
        toAction(VoidAction)
          .toAction(RefundAction)
          .toAction(LookAction)
          .toFinish(OrderedFinish),
      )
      .toFinish(OrderedFinish),
  ],
})
class OrderedWorkflow {}

/** Fails once `shop.given` tells of as many steps as the order names. */
@Action({
  name: "owner-late-jam-action",
  description: "Fails last",
  effect: "read-only",
  timeout: seconds(600),
  input: { order: PayOrderDto },
  deps: [ExecutionContext],
})
class LateJamAction {
  constructor(private readonly context: ExecutionContext) {}
  async execute({ order }: { order: PayOrderDto }): Promise<void> {
    const second = order.second.split("+")
      .at(-1) ?? "";
    while (!shop.given.some((one) => one.includes(`pay-second-action ${second} `)))
      await new Promise(setImmediate);
    if (rounds.isJamHeld) {
      const { signal } = this.context;
      rounds.held += 1;
      await new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(signal.reason as Error);
        });
      });
    }
    throw new JamError("late");
  }
}

/** The first step pays; a branch gets that payment again, the join fails, and its side path refunds. */
@startOf("owner-branch-workflow")
export class BranchStart {}
@finishOf("owner-branch-workflow")
class BranchFinish {}
@Workflow({
  ...lasting,
  name: "owner-branch-workflow",
  flow: [
    onStart(BranchStart)
      .toAction(FirstAction)
      .inParallel([toAction(SecondAction), toAction(LateJamAction)])
      .join()
      .onError(JamError, toAction(LookAction)
        .toAction(RefundAction)
        .toFinish(BranchFinish))
      .toAction(ShipAction)
      .toFinish(BranchFinish),
  ],
})
class BranchWorkflow {}

/** Pays for good: once it is confirmed, nothing undoes it. */
@Action({
  name: "owner-confirm-action",
  description: "Confirms the payment",
  effect: "read-only",
  timeout: seconds(60),
  input: { order: PayOrderDto },
})
class ConfirmAction {
  execute(_input: { order: PayOrderDto }): Promise<void> {
    return Promise.resolve();
  }
}
@Action({
  name: "owner-settled-action",
  description: "Pays",
  effect: "idempotent",
  timeout: seconds(60),
  input: { order: PayOrderDto },
  deps: [Idempotency, ExecutionContext],
  compensateWith: RefundAction,
  committedBy: ConfirmAction,
})
class SettledAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  execute({ order }: { order: Tracked<PayOrderDto> }): Promise<void> {
    return done(order.first, order, this.idempotency, this.context);
  }
}

/** The first step pays for good; a branch gets that payment again, the join fails, and the flow goes on with the order paid. */
@startOf("owner-settled-workflow")
export class SettledStart {}
@finishOf("owner-settled-workflow")
class SettledFinish {}
@Workflow({
  ...lasting,
  name: "owner-settled-workflow",
  flow: [
    onStart(SettledStart)
      .toAction(SettledAction)
      .toAction(ConfirmAction)
      .inParallel([toAction(SecondAction), toAction(LateJamAction)])
      .join()
      .onError(JamError, toAction(LookAction)
        .toFinish(SettledFinish))
      .toAction(ShipAction)
      .toFinish(SettledFinish),
  ],
})
class SettledWorkflow {}

/** A child pays for good, a later step of it gets that payment again, and the child finishes; then the parent's join fails. */
@startOf("owner-settled-child-workflow")
class SettledChildStart {}
@finishOf("owner-settled-child-workflow")
class SettledChildFinish {}
@Workflow({
  ...lasting,
  name: "owner-settled-child-workflow",
  flow: [
    onStart(SettledChildStart)
      .toAction(SettledAction)
      .toAction(ConfirmAction)
      .toAction(SecondAction)
      .toFinish(SettledChildFinish),
  ],
})
class SettledChildWorkflow {}
@startOf("owner-moved-workflow")
export class MovedStart {}
@finishOf("owner-moved-workflow")
class MovedFinish {}
@Workflow({
  ...lasting,
  name: "owner-moved-workflow",
  flow: [
    onStart(MovedStart)
      .inParallel([toWorkflow(SettledChildWorkflow), toAction(LateJamAction)])
      .join()
      .onError(JamError, toAction(LookAction)
        .toFinish(MovedFinish))
      .toAction(ShipAction)
      .toFinish(MovedFinish),
  ],
})
class MovedWorkflow {}

/** The same, one level further down: the child that paid is a child of the parent's child. */
@startOf("owner-middle-workflow")
class MiddleStart {}
@finishOf("owner-middle-workflow")
class MiddleFinish {}
@Workflow({
  ...lasting,
  name: "owner-middle-workflow",
  flow: [onStart(MiddleStart)
    .toWorkflow(SettledChildWorkflow)
    .toFinish(MiddleFinish)],
})
class MiddleWorkflow {}
@startOf("owner-moved-twice-workflow")
export class MovedTwiceStart {}
@finishOf("owner-moved-twice-workflow")
class MovedTwiceFinish {}
@Workflow({
  ...lasting,
  name: "owner-moved-twice-workflow",
  flow: [
    onStart(MovedTwiceStart)
      .inParallel([toWorkflow(MiddleWorkflow), toAction(LateJamAction)])
      .join()
      .onError(JamError, toAction(LookAction)
        .toFinish(MovedTwiceFinish))
      .toAction(ShipAction)
      .toFinish(MovedTwiceFinish),
  ],
})
class MovedTwiceWorkflow {}

/** Stands between the payer and the join. */
@Action({
  name: "owner-check-action",
  description: "Checks the order",
  effect: "read-only",
  timeout: seconds(60),
  input: { order: PayOrderDto },
})
class CheckAction {
  execute(_input: { order: PayOrderDto }): Promise<void> {
    return Promise.resolve();
  }
}

/** Pays, and declares no undo: what it paid stands once it succeeded. */
@Action({
  name: "owner-plain-action",
  description: "Pays",
  effect: "idempotent",
  timeout: seconds(60),
  input: { order: PayOrderDto },
  deps: [Idempotency, ExecutionContext],
})
class PlainAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  execute({ order }: { order: Tracked<PayOrderDto> }): Promise<void> {
    return done(order.first, order, this.idempotency, this.context);
  }
}

/** The step without an undo pays, or fails after it paid; a later one with an undo gets that payment, and then all fails. */
@startOf("owner-plain-workflow")
export class PlainStart {}
@finishOf("owner-plain-workflow")
class PlainFinish {}
@Workflow({
  ...lasting,
  name: "owner-plain-workflow",
  flow: [
    onStart(PlainStart)
      .toAction(PlainAction)
      .onError(JamError, toAction(SecondAction))
      .toAction(SecondAction),
    onAction(SecondAction)
      .toAction(ShipAction)
      .toFinish(PlainFinish),
  ],
})
class PlainWorkflow {}

/** The same payer, and a branch of a join that fails gets its payment. */
@startOf("owner-plain-join-workflow")
export class PlainJoinStart {}
@finishOf("owner-plain-join-workflow")
class PlainJoinFinish {}
@Workflow({
  ...lasting,
  name: "owner-plain-join-workflow",
  flow: [
    onStart(PlainJoinStart)
      .toAction(PlainAction)
      .onError(JamError, toAction(CheckAction))
      .toAction(CheckAction),
    onAction(CheckAction)
      .inParallel([toAction(SecondAction), toAction(LateJamAction)])
      .join()
      .onError(JamError, toAction(LookAction)
        .toFinish(PlainJoinFinish))
      .toAction(ShipAction)
      .toFinish(PlainJoinFinish),
  ],
})
class PlainJoinWorkflow {}

/** The same payer and the step after it in a child that finishes; then the parent's join fails. */
@startOf("owner-plain-child-workflow")
class PlainChildStart {}
@finishOf("owner-plain-child-workflow")
class PlainChildFinish {}
@Workflow({
  ...lasting,
  name: "owner-plain-child-workflow",
  flow: [
    onStart(PlainChildStart)
      .toAction(PlainAction)
      .onError(JamError, toAction(SecondAction))
      .toAction(SecondAction),
    onAction(SecondAction)
      .toFinish(PlainChildFinish),
  ],
})
class PlainChildWorkflow {}
@startOf("owner-plain-parent-workflow")
export class PlainParentStart {}
@finishOf("owner-plain-parent-workflow")
class PlainParentFinish {}
@Workflow({
  ...lasting,
  name: "owner-plain-parent-workflow",
  flow: [
    onStart(PlainParentStart)
      .inParallel([toWorkflow(PlainChildWorkflow), toAction(LateJamAction)])
      .join()
      .onError(JamError, toAction(LookAction)
        .toFinish(PlainParentFinish))
      .toAction(ShipAction)
      .toFinish(PlainParentFinish),
  ],
})
class PlainParentWorkflow {}

/** Both steps are branches of the join that fails. */
@startOf("owner-beside-workflow")
export class BesideStart {}
@finishOf("owner-beside-workflow")
class BesideFinish {}
@Workflow({
  ...lasting,
  name: "owner-beside-workflow",
  flow: [
    onStart(BesideStart)
      .inParallel([toAction(FirstAction), toAction(SecondAction), toAction(LateJamAction)])
      .join()
      .onError(JamError, toAction(LookAction)
        .toFinish(BesideFinish))
      .toAction(ShipAction)
      .toFinish(BesideFinish),
  ],
})
class BesideWorkflow {}

/** The branch itself fails after its payment, and the join's side path refunds. */
@startOf("owner-jam-workflow")
export class JamBranchStart {}
@finishOf("owner-jam-workflow")
class JamBranchFinish {}
@Workflow({
  ...lasting,
  name: "owner-jam-workflow",
  flow: [
    onStart(JamBranchStart)
      .inParallel([toAction(FirstAction), toAction(ShipAction)])
      .join()
      .onError(JamError, toAction(RefundAction)
        .toAction(LookAction)
        .toFinish(JamBranchFinish))
      .toFinish(JamBranchFinish),
  ],
})
class JamBranchWorkflow {}

/** Two branches of one execution that answer: the quorum counts the second one only, and undoes the first. */
const answering = {
  effect: "idempotent",
  timeout: seconds(60),
  input: { order: PayOrderDto },
  output: PayOrderDto,
  deps: [Idempotency, ExecutionContext],
  compensateWith: RefundAction,
} as const;
const answerOf = ({ orderId, first, second, then }: PayOrderDto): PayOrderDto => ({
  orderId,
  first,
  second,
  then,
});
@Action({ ...answering, name: "owner-excluded-action", description: "Pays, and is not counted" })
export class ExcludedAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  async execute({ order }: { order: Tracked<PayOrderDto> }): Promise<PayOrderDto> {
    await done(order.first, order, this.idempotency, this.context);
    return answerOf(order);
  }
}
@Action({ ...answering, name: "owner-winner-action", description: "Is counted" })
export class WinnerAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  async execute({ order }: { order: Tracked<PayOrderDto> }): Promise<PayOrderDto> {
    await done(order.second, order, this.idempotency, this.context);
    return answerOf(order);
  }
}
@Arbiter({ name: "owner-winner-arbiter", timeout: seconds(30) })
class WinnerArbiter {
  @Arbitrate(ExcludedAction)
  isExcluded(_answer: PayOrderDto): boolean {
    return false;
  }
  @Arbitrate(WinnerAction)
  isWinner(_answer: PayOrderDto): boolean {
    return true;
  }
}
@startOf("owner-winner-workflow")
export class WinnerStart {}
@finishOf("owner-winner-workflow")
class WinnerFinish {}
@finishOf("owner-winner-missed-workflow")
class WinnerMissedFinish {}
@Workflow({
  ...lasting,
  name: "owner-winner-workflow",
  flow: [
    onStart(WinnerStart)
      .inParallel([toAction(ExcludedAction), toAction(WinnerAction)])
      .arbitratedBy(WinnerArbiter)
      .joinQuorum({ min: 1, max: 2 })
      .onError(StepError.QuorumNotReached, toFinish(WinnerMissedFinish))
      .toAction(CountAction)
      .toFinish(WinnerFinish),
  ],
})
class WinnerWorkflow {}

export const OWNER_WORKFLOWS = [
  PlainWorkflow,
  PlainJoinWorkflow,
  PlainChildWorkflow,
  PlainParentWorkflow,
  WinnerWorkflow,
  RoundsWorkflow,
  LoopChargesWorkflow,
  StandingWorkflow,
  OrderedWorkflow,
  BranchWorkflow,
  SettledWorkflow,
  SettledChildWorkflow,
  MovedWorkflow,
  MiddleWorkflow,
  MovedTwiceWorkflow,
  BesideWorkflow,
  JamBranchWorkflow,
] as const;
export type OwnerStart =
  | typeof PlainStart
  | typeof PlainJoinStart
  | typeof PlainParentStart
  | typeof WinnerStart
  | typeof RoundsStart
  | typeof LoopChargesStart
  | typeof StandingStart
  | typeof OrderedStart
  | typeof BranchStart
  | typeof SettledStart
  | typeof MovedStart
  | typeof MovedTwiceStart
  | typeof BesideStart
  | typeof JamBranchStart;
