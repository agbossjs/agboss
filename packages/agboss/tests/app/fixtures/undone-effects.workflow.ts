import {
  Action,
  Arbiter,
  Arbitrate,
  DecidedBy,
  ExecutionContext,
  Idempotency,
  listOf,
  OutboundRecovery,
  Reconciliation,
  Router,
  StepError,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { Text } from "../../../src/dto/index.js";
import { days, seconds } from "../../../src/units/index.js";
import { onAction, onStart, toAction, toFinish, toWorkflow } from "../../helpers/flow.js";

/**
 * Steps that get one payment more than once (#1621): two steps of an execution, one step visited twice, two children of one
 * tree. What a step does is told by the order, one word after the other, joined by "+": see `WORDS`. The refund has no business
 * key of its own, so each run of it is a request of its own to the provider.
 */

const fresh = () => ({
  /** What the provider was asked for, in order. */
  sent: [] as string[],
  /** What each step was given: `<execution> <step> <word> <status>`. */
  given: [] as string[],
  /** What a step's word threw: `<execution> <step> <word> <code>`. */
  refused: [] as string[],
  /** Whether the provider declines the gift card. */
  isGiftDeclined: true,
  /** Whether the provider keeps its answers back, and the answers it keeps. */
  isSlow: false,
  answers: [] as (() => void)[],
  /** How many steps have begun to ask for a payment. */
  asked: 0,
  /** The executions whose shipping waits, and how each goes on. */
  waiting: new Map<string, () => void>(),
  rounds: 0,
});
export const shop = fresh();
export const reopenShop = (): void => {
  Object.assign(shop, fresh());
};
export const timesSent = (what: string): number =>
  shop.sent.filter((one) => one.startsWith(what)).length;

export class NoStockError extends Error {}
export class JamError extends Error {}
class DeclinedError extends Error {}

export class PayOrderDto {
  @Text({ prompt: "the order" }) orderId!: string;
  @Text({ prompt: "what the first step does" }) first!: string;
  @Text({ prompt: "what the second step does" }) second!: string;
  @Text({ prompt: "ok, fails, waits or all fails" }) then!: string;
}
type Order = Tracked<PayOrderDto>;

/** The order as a step gives it on: every step gives a value of its own. */
const copyOf = ({ orderId, first, second, then }: Order): PayOrderDto => ({
  orderId,
  first,
  second,
  then,
});

const base = {
  effect: "idempotent",
  timeout: seconds(60),
  input: { order: PayOrderDto },
  deps: [Idempotency, ExecutionContext],
} as const;
const reading = { ...base, effect: "read-only", deps: [ExecutionContext] } as const;

interface Sent {
  readonly name: string;
  readonly key?: string;
  readonly onUnknown?: "fail" | "hold";
  readonly fails?: () => Error | undefined;
}

const sentOnce = (idempotency: Idempotency, { name, key, onUnknown, fails }: Sent) =>
  idempotency.sendOnce({
    name,
    ...(key === undefined ? {} : { key }),
    ...(onUnknown === undefined ? {} : { onUnknown }),
    target: "payments",
    request: { name },
    timeout: seconds(20),
    ttl: days(2),
    isDefiniteFailure: (error: unknown) => error instanceof DeclinedError,
    recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
      Promise.resolve(Reconciliation.unknown("not looked up")),
    ),
    send: () => {
      shop.sent.push(key ?? name);
      const error = fails?.();
      if (error !== undefined) return Promise.reject(error);
      if (!shop.isSlow) return Promise.resolve({ id: name });
      return new Promise<{ id: string }>((resolve) => {
        shop.answers.push(() => {
          resolve({ id: name });
        });
      });
    },
  });

type Word = (
  idempotency: Idempotency,
  order: Order,
  executionId: string,
) => Promise<{ readonly status: string }>;

const WORDS: Readonly<Record<string, Word>> = {
  /** The payment, sent. */
  pay: (idempotency, { orderId }) =>
    sentOnce(idempotency, { name: "charge", key: `charge:${orderId}` }),
  /** The payment, written. */
  write: (idempotency, { orderId }) =>
    idempotency.runOnce({
      name: "charge",
      key: `charge:${orderId}`,
      fingerprint: { orderId },
      ttl: days(2),
      execute: () => {
        shop.sent.push(`charge:${orderId}`);
        return { id: orderId };
      },
    }),
  /** One more payment for the same order, under a key of its own. */
  part: (idempotency, { orderId }) => {
    const key = `charge:${orderId}:${String(timesSent("charge:") + 1)}`;
    return sentOnce(idempotency, { name: "charge", key });
  },
  /** Something of the execution's own. */
  own: (idempotency, _order, executionId) =>
    sentOnce(idempotency, { name: "label", key: `label:${executionId}` }),
  /** The same without a business key. */
  note: (idempotency) => sentOnce(idempotency, { name: "note" }),
  /** The gift card, declined for certain while the provider says so; the step goes on. */
  gift: async (idempotency, { orderId }) => {
    try {
      return await sentOnce(idempotency, {
        name: "gift",
        key: `gift:${orderId}`,
        fails: () => (shop.isGiftDeclined ? new DeclinedError("declined") : undefined),
      });
    } catch (error) {
      if (!shop.isGiftDeclined) throw error;
      return { status: "declined" };
    }
  },
  /** A payment nobody can say the end of; the step goes on. */
  doubt: async (idempotency, { orderId }) => {
    try {
      return await sentOnce(idempotency, {
        name: "doubt",
        key: `doubt:${orderId}`,
        onUnknown: "fail",
        fails: () => new Error("socket closed"),
      });
    } catch {
      return { status: "unknown" };
    }
  },
  /** Goes on once the payment is recorded: another step made it. */
  waitPaid: async () => {
    while (!shop.given.some((one) => / (pay|write) (sent|ran)$/u.test(one)))
      await new Promise(setImmediate);
    return { status: "waited" };
  },
  jam: () => Promise.reject(new JamError("no label")),
};

/** Does what `words` says, one after the other. */
export async function done(
  words: string,
  order: Order,
  idempotency: Idempotency,
  { executionId, step }: ExecutionContext,
): Promise<void> {
  for (const word of words.split("+")
    .filter((one) => one !== "-")) {
    const at = `${executionId} ${step.nodeId} ${word}`;
    const doing = WORDS[word];
    shop.asked += 1;
    if (doing === undefined) throw new Error(`no word ${word}`);
    try {
      const { status } = await doing(idempotency, order, executionId);
      shop.given.push(`${at} ${status}`);
    } catch (error) {
      shop.refused.push(`${at} ${String((error as { code?: string }).code)}`);
      throw error;
    }
  }
}

@Action({ ...base, name: "pay-refund-action", description: "Refunds" })
export class RefundAction {
  constructor(
    private readonly idempotency: Idempotency,
    readonly context: ExecutionContext,
  ) {}
  async execute(_input: { order: Order }): Promise<void> {
    await sentOnce(this.idempotency, { name: "refund" });
  }
}

@Action({ ...base, name: "pay-void-action", description: "Voids the payment" })
export class VoidAction {
  constructor(
    private readonly idempotency: Idempotency,
    readonly context: ExecutionContext,
  ) {}
  async execute(_input: { order: Order }): Promise<void> {
    await sentOnce(this.idempotency, { name: "void" });
  }
}

@Action({ ...base, name: "pay-first-action", description: "First", compensateWith: RefundAction })
export class FirstAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  execute({ order }: { order: Order }): Promise<void> {
    const { step } = this.context;
    const words = step.visitNumber === 1 ? order.first : order.second;
    return done(words, order, this.idempotency, this.context);
  }
}

@Action({ ...base, name: "pay-second-action", description: "Second", compensateWith: RefundAction })
export class SecondAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  execute({ order }: { order: Order }): Promise<void> {
    return done(order.second, order, this.idempotency, this.context);
  }
}

@Action({ ...base, name: "pay-voided-action", description: "Voided", compensateWith: VoidAction })
export class VoidedAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  execute({ order }: { order: Order }): Promise<void> {
    return done(order.second, order, this.idempotency, this.context);
  }
}

@Action({ ...reading, name: "pay-ship-action", description: "Ships", output: PayOrderDto })
export class ShipAction {
  constructor(private readonly context: ExecutionContext) {}
  async execute({ order }: { order: Order }): Promise<PayOrderDto> {
    const { executionId, signal } = this.context;
    if (order.then === "waits")
      await new Promise<void>((resolve, reject) => {
        shop.waiting.set(executionId, resolve);
        signal.addEventListener("abort", () => {
          reject(signal.reason as Error);
        });
      });
    if (order.then !== "ok") throw new NoStockError("nothing to ship");
    return copyOf(order);
  }
}

@Action({ ...reading, name: "pay-look-action", description: "Looks at it", output: PayOrderDto })
export class LookAction {
  execute({ order }: { order: Order }): Promise<PayOrderDto> {
    if (order.then === "all fails") return Promise.reject(new Error("nothing works"));
    return Promise.resolve(copyOf(order));
  }
}

@Action({
  ...reading,
  input: { orders: listOf(PayOrderDto) },
  name: "pay-count-action",
  description: "Reads what the children did",
  output: PayOrderDto,
})
export class CountAction {
  execute({ orders: [order] }: { orders: readonly Order[] }): Promise<PayOrderDto> {
    if (order === undefined) throw new Error("no order");
    return Promise.resolve(copyOf(order));
  }
}

const lasting = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;
const startOf = (name: string): ReturnType<typeof WorkflowStart> =>
  WorkflowStart({ name: `${name}-start`, description: "An order", input: PayOrderDto });
const finishOf = (name: string): ReturnType<typeof WorkflowFinish> =>
  WorkflowFinish({ name: `${name}-finish`, description: "Done", output: PayOrderDto });

@startOf("pay-twice-workflow")
export class TwiceStart {}
@finishOf("pay-twice-workflow")
class TwiceFinish {}
@Workflow({
  ...lasting,
  name: "pay-twice-workflow",
  flow: [
    onStart(TwiceStart)
      .toAction(FirstAction)
      .toAction(SecondAction)
      .toAction(ShipAction)
      .toFinish(TwiceFinish),
  ],
})
class TwiceWorkflow {}

/** Only the first step has something to undo. */
@startOf("pay-once-workflow")
export class OnceStart {}
@finishOf("pay-once-workflow")
class OnceFinish {}
@Workflow({
  ...lasting,
  name: "pay-once-workflow",
  flow: [onStart(OnceStart)
    .toAction(FirstAction)
    .toAction(ShipAction)
    .toFinish(OnceFinish)],
})
class OnceWorkflow {}

/** The first step fails after its words, and the second one does the work. */
@startOf("pay-jam-workflow")
export class JamStart {}
@finishOf("pay-jam-workflow")
class JamFinish {}
@Workflow({
  ...lasting,
  name: "pay-jam-workflow",
  flow: [
    onStart(JamStart)
      .toAction(FirstAction)
      .onError(JamError, toAction(SecondAction)
        .toAction(ShipAction)
        .toFinish(JamFinish))
      .toAction(LookAction)
      .toFinish(JamFinish),
  ],
})
class JamWorkflow {}

/** The first step fails after its words, and two later ones do the work: each has an undo action of its own. */
@startOf("pay-heirs-workflow")
export class HeirsStart {}
@finishOf("pay-heirs-workflow")
class HeirsFinish {}
@Workflow({
  ...lasting,
  name: "pay-heirs-workflow",
  flow: [
    onStart(HeirsStart)
      .toAction(FirstAction)
      .onError(JamError, toAction(SecondAction)
        .toAction(VoidedAction)
        .toAction(ShipAction)
        .toFinish(HeirsFinish))
      .toAction(LookAction)
      .toFinish(HeirsFinish),
  ],
})
class HeirsWorkflow {}

@Router({
  name: "pay-again-router",
  description: "Once more",
  decidedBy: DecidedBy.Code,
  timeout: seconds(30),
  maxVisits: 5,
  input: { order: PayOrderDto },
  routes: [FirstAction, ShipAction],
})
class AgainRouter {
  route(): unknown {
    shop.rounds += 1;
    return shop.rounds === 1 ? FirstAction : ShipAction;
  }
}
@startOf("pay-loop-workflow")
export class LoopStart {}
@finishOf("pay-loop-workflow")
class LoopFinish {}
@Workflow({
  ...lasting,
  name: "pay-loop-workflow",
  flow: [
    onStart(LoopStart)
      .toAction(FirstAction),
    onAction(FirstAction)
      .toRouter(AgainRouter)
      .onRoute(toAction(FirstAction))
      .onRoute(toAction(ShipAction)
        .toFinish(LoopFinish)),
  ],
})
class LoopWorkflow {}

@startOf("pay-voided-last-workflow")
export class VoidedLastStart {}
@finishOf("pay-voided-last-workflow")
class VoidedLastFinish {}
@Workflow({
  ...lasting,
  name: "pay-voided-last-workflow",
  flow: [
    onStart(VoidedLastStart)
      .toAction(FirstAction)
      .toAction(VoidedAction)
      .toAction(ShipAction)
      .toFinish(VoidedLastFinish),
  ],
})
class VoidedLastWorkflow {}

@startOf("pay-voided-first-workflow")
export class VoidedFirstStart {}
@finishOf("pay-voided-first-workflow")
class VoidedFirstFinish {}
@Workflow({
  ...lasting,
  name: "pay-voided-first-workflow",
  flow: [
    onStart(VoidedFirstStart)
      .toAction(VoidedAction)
      .toAction(FirstAction)
      .toAction(ShipAction)
      .toFinish(VoidedFirstFinish),
  ],
})
class VoidedFirstWorkflow {}

@startOf("pay-side-workflow")
export class SideStart {}
@finishOf("pay-side-workflow")
class SideFinish {}
@Workflow({
  ...lasting,
  name: "pay-side-workflow",
  flow: [
    onStart(SideStart)
      .toAction(FirstAction)
      .toAction(ShipAction)
      .onError(NoStockError, toAction(RefundAction)
        .toAction(LookAction)
        .toFinish(SideFinish))
      .toFinish(SideFinish),
  ],
})
class SideWorkflow {}

@startOf("pay-one-workflow")
export class OneStart {}
@finishOf("pay-one-workflow")
export class OneFinish {}
@Workflow({
  ...lasting,
  name: "pay-one-workflow",
  flow: [onStart(OneStart)
    .toAction(FirstAction)
    .toAction(LookAction)
    .toFinish(OneFinish)],
})
export class OneWorkflow {}

@startOf("pay-other-workflow")
export class OtherStart {}
@finishOf("pay-other-workflow")
export class OtherFinish {}
@Workflow({
  ...lasting,
  name: "pay-other-workflow",
  flow: [onStart(OtherStart)
    .toAction(SecondAction)
    .toAction(LookAction)
    .toFinish(OtherFinish)],
})
export class OtherWorkflow {}

@startOf("pay-family-workflow")
export class FamilyStart {}
@finishOf("pay-family-workflow")
class FamilyFinish {}
@Workflow({
  ...lasting,
  name: "pay-family-workflow",
  flow: [
    onStart(FamilyStart)
      .toWorkflow(OneWorkflow)
      .toWorkflow(OtherWorkflow)
      .toAction(ShipAction)
      .toFinish(FamilyFinish),
  ],
})
class FamilyWorkflow {}

/** Counts the second child only: the first one's work is undone at the join. */
@Arbiter({ name: "pay-other-arbiter", timeout: seconds(30) })
export class OtherArbiter {
  @Arbitrate(OneWorkflow)
  isOne(_answer: PayOrderDto): boolean {
    return false;
  }
  @Arbitrate(OtherWorkflow)
  isOther(_answer: PayOrderDto): boolean {
    return true;
  }
}
@startOf("pay-quorum-workflow")
export class QuorumStart {}
@finishOf("pay-quorum-workflow")
export class QuorumFinish {}
@finishOf("pay-quorum-missed-workflow")
export class QuorumMissedFinish {}
@Workflow({
  ...lasting,
  name: "pay-quorum-workflow",
  flow: [
    onStart(QuorumStart)
      .inParallel([toWorkflow(OneWorkflow), toWorkflow(OtherWorkflow)])
      .arbitratedBy(OtherArbiter)
      .joinQuorum({ min: 1, max: 2 })
      .onError(StepError.QuorumNotReached, toFinish(QuorumMissedFinish))
      .toAction(CountAction)
      .toFinish(QuorumFinish),
  ],
})
export class QuorumWorkflow {}

@startOf("pay-join-workflow")
export class JoinStart {}
@finishOf("pay-join-workflow")
class JoinFinish {}
@Workflow({
  ...lasting,
  name: "pay-join-workflow",
  flow: [
    onStart(JoinStart)
      .inParallel([toAction(FirstAction), toAction(SecondAction)])
      .joinQuorum({ min: 2 })
      .onError(StepError.QuorumNotReached, toAction(LookAction)
        .toFinish(JoinFinish))
      .toAction(ShipAction)
      .toFinish(JoinFinish),
  ],
})
class JoinWorkflow {}

export const PAY_WORKFLOWS = [
  TwiceWorkflow,
  OnceWorkflow,
  JamWorkflow,
  HeirsWorkflow,
  LoopWorkflow,
  VoidedLastWorkflow,
  VoidedFirstWorkflow,
  SideWorkflow,
  OneWorkflow,
  OtherWorkflow,
  FamilyWorkflow,
  QuorumWorkflow,
  JoinWorkflow,
] as const;
export type PayStart =
  | typeof TwiceStart
  | typeof OnceStart
  | typeof JamStart
  | typeof HeirsStart
  | typeof LoopStart
  | typeof VoidedLastStart
  | typeof VoidedFirstStart
  | typeof SideStart
  | typeof FamilyStart
  | typeof QuorumStart
  | typeof JoinStart;
