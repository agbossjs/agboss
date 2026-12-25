import { afterEach, describe, expect, test as it } from "vitest";
import { analyseWorkflow } from "../../src/flow/analyse/analyse.js";
import {
  Action,
  Application,
  ConfigError,
  DecidedBy,
  ExecutionContext,
  HoldReason,
  Idempotency,
  LimitError,
  OutboundRecovery,
  Reconciliation,
  Router,
  SpendRecorder,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  optional,
} from "../../src/index.js";
import { Text } from "../../src/dto/index.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { days, seconds, usd } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onAction, onStart, toAction, toWorkflow } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

/**
 * An undo action on an `.onError` side path (#1621) follows the rule of the automatic undo: it does not run for a payment another
 * execution made. The node is skipped, with its reason in the step's record, and the flow goes on; a step with an effect of its
 * own beside a foreign one holds the tree, and so does a later node that needs what the undo would have given.
 */

sqliteFilePerTest();

const fresh = () => ({ sent: [] as string[], receipts: [] as string[], isStuck: false, stuck: 0 });
const seen = fresh();
afterEach(() => {
  Object.assign(seen, fresh());
});

class NoStockError extends Error {}
class LabelJamError extends Error {}

class OrderDto {
  @Text({ prompt: "the order" }) orderId!: string;
  @Text({ prompt: "what goes wrong" }) then!: string;
}
class RefundDto {
  @Text({ prompt: "the refund" }) refundId!: string;
}

const base = {
  effect: "idempotent",
  timeout: seconds(60),
  input: { order: OrderDto },
  deps: [Idempotency, ExecutionContext],
} as const;

const sendOnce = (idempotency: Idempotency, name: string, key: string): Promise<unknown> =>
  idempotency.sendOnce({
    name,
    key,
    target: "payments",
    request: { key },
    timeout: seconds(20),
    ttl: days(2),
    recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
      Promise.resolve(Reconciliation.unknown("not looked up")),
    ),
    send: () => {
      seen.sent.push(key);
      return Promise.resolve({ id: key });
    },
  });

@Action({ ...base, name: "side-refund-action", description: "Refunds", output: RefundDto })
class Refund {
  constructor(
    private readonly idempotency: Idempotency,
    readonly context: ExecutionContext,
  ) {}
  async execute({ order }: { order: OrderDto }): Promise<RefundDto> {
    await sendOnce(this.idempotency, "refund", `refund:${order.orderId}`);
    return { refundId: order.orderId };
  }
}

/** Charges the order; a label of its own beside it, and a failure after the charge, when the order says so. */
@Action({ ...base, name: "side-charge-action", description: "Charges", compensateWith: Refund })
class Charge {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  async execute({ order }: { order: OrderDto }): Promise<void> {
    await sendOnce(this.idempotency, "charge", `charge:${order.orderId}`);
    if (order.then === "mixed")
      await sendOnce(this.idempotency, "label", `label:${this.context.executionId}`);
    if (order.then === "charge fails") throw new LabelJamError("no label");
  }
}

const reading = {
  effect: "read-only",
  timeout: seconds(60),
  input: { order: OrderDto },
} as const;

@Action({
  ...reading,
  name: "side-next-action",
  description: "Goes on to the next order",
  output: OrderDto,
})
class NextOrder {
  execute({ order }: { order: OrderDto }): Promise<OrderDto> {
    return Promise.resolve({ orderId: `${order.orderId}-next`, then: order.then });
  }
}

@Action({
  ...reading,
  name: "side-copy-action",
  description: "Writes the same order anew",
  output: OrderDto,
})
class CopyOrder {
  execute({ order }: { order: OrderDto }): Promise<OrderDto> {
    return Promise.resolve({ orderId: order.orderId, then: order.then });
  }
}

@Action({ ...reading, name: "side-ship-action", description: "Ships or fails", output: OrderDto })
class Ship {
  execute({ order }: { order: OrderDto }): Promise<OrderDto> {
    if (order.then !== "ok") return Promise.reject(new NoStockError("nothing to ship"));
    return Promise.resolve(order);
  }
}

@Action({
  ...reading,
  name: "side-look-action",
  description: "Looks at the failure; may be stuck",
  deps: [ExecutionContext],
})
class Look {
  constructor(private readonly context: ExecutionContext) {}
  async execute({ order }: { order: OrderDto }): Promise<void> {
    if (order.then === "all fails") throw new Error("nothing works");
    if (!seen.isStuck) return;
    seen.isStuck = false;
    seen.stuck += 1;
    const { signal } = this.context;
    await new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        reject(signal.reason as Error);
      });
    });
  }
}

@Action({
  ...reading,
  name: "side-tell-action",
  description: "Tells the buyer, with the refund when there is one",
  input: { order: OrderDto, refund: optional(RefundDto) },
})
class Tell {
  execute({ refund }: { order: OrderDto; refund?: RefundDto }): Promise<void> {
    seen.receipts.push(refund?.refundId ?? "no refund");
    return Promise.resolve();
  }
}

@Action({
  ...reading,
  name: "side-book-action",
  description: "Books the refund",
  input: { refund: RefundDto },
})
class Book {
  execute({ refund }: { refund: RefundDto }): Promise<void> {
    seen.receipts.push(refund.refundId);
    return Promise.resolve();
  }
}

/** Goes round once: the first order is charged, then the next one by the same step. */
const goingOn = {
  description: "The next order, or on",
  decidedBy: DecidedBy.Code,
  timeout: seconds(30),
  maxVisits: 5,
  input: { order: OrderDto },
} as const;
const isNext = ({ orderId }: OrderDto): boolean => orderId.endsWith("-next");

@Action({
  ...reading,
  name: "side-ship-or-out-action",
  description: "Passes through so the router chooses without replacing the order in scope",
})
class ShipOrOut {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Router({ ...goingOn, name: "side-two-router", routes: [NextOrder, ShipOrOut] })
class TwoRouter {
  route({ order }: { order: OrderDto }): unknown {
    return isNext(order) ? ShipOrOut : NextOrder;
  }
}

@Router({ ...goingOn, name: "side-copied-router", routes: [NextOrder, CopyOrder] })
class CopiedRouter {
  route({ order }: { order: OrderDto }): unknown {
    return isNext(order) ? CopyOrder : NextOrder;
  }
}

const lasting = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;

@WorkflowStart({ name: "side-told-workflow-start", description: "An order", input: OrderDto })
class ToldStart {}
@WorkflowFinish({ name: "side-told-workflow-finish", description: "Done", output: OrderDto })
class ToldFinish {}
@Workflow({
  ...lasting,
  name: "side-told-workflow",
  flow: [
    onStart(ToldStart)
      .toAction(Charge)
      .onError(LabelJamError, toAction(Look).toAction(Refund))
      .toAction(Ship)
      .onError(NoStockError, toAction(Refund))
      .toFinish(ToldFinish),
    onAction(Refund).toAction(Tell).toFinish(ToldFinish),
  ],
})
class Told {}

@WorkflowStart({ name: "side-booked-workflow-start", description: "An order", input: OrderDto })
class BookedStart {}
@WorkflowFinish({ name: "side-booked-workflow-finish", description: "Done", output: OrderDto })
class BookedFinish {}
@Workflow({
  ...lasting,
  name: "side-booked-workflow",
  flow: [
    onStart(BookedStart)
      .toAction(Charge)
      .toAction(Ship)
      .onError(NoStockError, toAction(Refund).toAction(Look).toAction(Book).toFinish(BookedFinish))
      .toFinish(BookedFinish),
  ],
})
class Booked {}

@Router({ ...goingOn, name: "side-ship-router", routes: [Refund, Tell] })
class ShipRouter {
  route({ order }: { order: OrderDto }): unknown {
    return order.then === "ok" ? Tell : Refund;
  }
}

@WorkflowStart({ name: "side-two-workflow-start", description: "Two orders", input: OrderDto })
class TwoStart {}
@WorkflowFinish({ name: "side-two-workflow-finish", description: "Done", output: OrderDto })
class TwoFinish {}
@Workflow({
  ...lasting,
  name: "side-two-workflow",
  flow: [
    onStart(TwoStart).toAction(Charge),
    onAction(Charge)
      .toRouter(TwoRouter)
      .onRoute(toAction(NextOrder).toAction(Charge))
      .onRoute(
        toAction(ShipOrOut)
          .toRouter(ShipRouter)
          .onRoute(toAction(Refund).toAction(Look).toAction(Tell))
          .onRoute(toAction(Tell)),
      ),
    onAction(Tell).toFinish(TwoFinish),
  ],
})
class Two {}

/** Spends more than an execution may. */
@Action({
  ...reading,
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  name: "side-dear-action",
  description: "Asks a carrier that is too dear",
  deps: [SpendRecorder],
})
class AskCarrier {
  constructor(private readonly spendRecorder: SpendRecorder) {}
  execute(_input: { order: OrderDto }): Promise<void> {
    this.spendRecorder.record({ service: "carrier-api", cost: usd(150) });
    return Promise.resolve();
  }
}

@Router({ ...goingOn, name: "side-dear-router", routes: [NextOrder, AskCarrier] })
class DearRouter {
  route({ order }: { order: OrderDto }): unknown {
    return isNext(order) ? AskCarrier : NextOrder;
  }
}

/** The refund is a step of the main path, which the exhausted budget holds back; its own side path goes on. */
@WorkflowStart({ name: "side-dear-workflow-start", description: "One order", input: OrderDto })
class DearStart {}
@WorkflowFinish({ name: "side-dear-workflow-finish", description: "Done", output: OrderDto })
class DearFinish {}
@Workflow({
  ...lasting,
  name: "side-dear-workflow",
  flow: [
    onStart(DearStart)
      .toAction(Charge)
      .toAction(AskCarrier)
      .toAction(Refund)
      .onError(LimitError.Budget, toAction(Look).toFinish(DearFinish))
      .toAction(Tell)
      .toFinish(DearFinish),
  ],
})
class Dear {}

@WorkflowStart({
  name: "side-dear-loop-workflow-start",
  description: "Two orders",
  input: OrderDto,
})
class DearLoopStart {}
@WorkflowFinish({ name: "side-dear-loop-workflow-finish", description: "Done", output: OrderDto })
class DearLoopFinish {}
@Workflow({
  ...lasting,
  name: "side-dear-loop-workflow",
  flow: [
    onStart(DearLoopStart).toAction(Charge),
    onAction(Charge)
      .toRouter(DearRouter)
      .onRoute(toAction(NextOrder).toAction(Charge))
      .onRoute(
        toAction(AskCarrier)
          .toAction(Refund)
          .onError(LimitError.Budget, toAction(Look).toFinish(DearLoopFinish))
          .toAction(Tell)
          .toFinish(DearLoopFinish),
      ),
  ],
})
class DearLoop {}

@WorkflowStart({ name: "side-copied-workflow-start", description: "Two orders", input: OrderDto })
class CopiedStart {}
@WorkflowFinish({ name: "side-copied-workflow-finish", description: "Done", output: OrderDto })
class CopiedFinish {}
@Workflow({
  ...lasting,
  name: "side-copied-workflow",
  flow: [
    onStart(CopiedStart).toAction(Charge),
    onAction(Charge)
      .toRouter(CopiedRouter)
      .onRoute(toAction(NextOrder).toAction(Charge))
      .onRoute(
        toAction(CopyOrder)
          .toAction(ShipOrOut)
          .toRouter(ShipRouter)
          .onRoute(toAction(Refund).toAction(Tell))
          .onRoute(toAction(Tell)),
      ),
    onAction(Tell).toFinish(CopiedFinish),
  ],
})
class Copied {}

function applicationOf(isSqlite: boolean) {
  @Application({
    name: `side-${isSqlite ? "sqlite" : "memory"}-application`,
    version: "1.0.0",
    workflows: [Told, Booked, Two, Copied],
    budgets: TEST_BUDGETS,
    ...(isSqlite ? { storage: sqliteTestStorage() } : {}),
  })
  class SideApplication {}
  return SideApplication;
}

function dearApplicationOf(isSqlite: boolean) {
  @Application({
    name: `side-dear-${isSqlite ? "sqlite" : "memory"}-application`,
    version: "1.0.0",
    workflows: [Told, Dear],
    budgets: TEST_BUDGETS,
    ...(isSqlite ? { storage: sqliteTestStorage() } : {}),
  })
  class SideDearApplication {}
  return SideDearApplication;
}

type Start =
  typeof ToldStart | typeof BookedStart | typeof TwoStart | typeof CopiedStart | typeof DearStart;

/** Runs the order on a thread of its own; its output, or what it threw. */
const run = (app: TestApp, start: Start, orderId: string, then: string, threadId: string) =>
  execute(app, start, { orderId, then }, { threadId, includeRecord: true });

const refunds = (): readonly string[] => seen.sent.filter((one) => one.startsWith("refund:"));

for (const isSqlite of [false, true]) {
  const test = testWith(applicationOf(isSqlite), { storage: "listed" });
  const dearTest = testWith(dearApplicationOf(isSqlite), { storage: "listed" });

  describe(
    isSqlite ? "an undo on a side path, SQLite" : "an undo on a side path, in memory",
    () => {
      test("another execution's payment: the undo is skipped, recorded, and the flow goes on", async ({
        app,
      }) => {
        const first = await run(app, ToldStart, "o7", "ok", "t-a");
        const second = await run(app, ToldStart, "o7", "ship fails", "t-b");

        expect(second.status).toBe("finished");
        expect(refunds()).toEqual([]);
        expect(seen.receipts).toEqual(["no refund"]);
        expect(second.compensations).toEqual([]);
        const steps = (second.record?.steps ?? []).filter(
          ({ undoSkipped }) => undoSkipped !== undefined,
        );
        expect(steps).toMatchObject([
          {
            step: { nodeId: "side-refund-action" },
            undoSkipped: {
              compensated: { nodeId: "side-charge-action" },
              own: [],
              others: [{ name: "charge", executionId: first.executionId }],
            },
          },
        ]);
      });

      test("its own payment is refunded once, as before", async ({ app }) => {
        const output = await run(app, ToldStart, "o7", "ship fails", "t-b");

        expect(refunds()).toEqual(["refund:o7"]);
        expect(seen.receipts).toEqual(["o7"]);
        expect(output.compensations).toHaveLength(1);
        expect(
          (output.record?.steps ?? []).every(({ undoSkipped }) => undoSkipped === undefined),
        ).toBe(true);
      });

      for (const isForeign of [true, false])
        test(`the charge fails after ${isForeign ? "another execution's" : "its own"} payment: ${isForeign ? "no refund" : "one refund"}`, async ({
          app,
        }) => {
          if (isForeign) await run(app, ToldStart, "o7", "ok", "t-a");
          const output = await run(app, ToldStart, "o7", "charge fails", "t-b");

          expect(output.status).toBe("finished");
          expect(refunds()).toEqual(isForeign ? [] : ["refund:o7"]);
        });

      test("an effect of its own beside it: held until a person has looked, then the flow goes on", async ({
        app,
        clock,
      }) => {
        await run(app, ToldStart, "o7", "ok", "t-a");
        await run(app, ToldStart, "o7", "mixed", "t-b");

        expect(refunds()).toEqual([]);
        expect(seen.receipts).toEqual([]);
        expect((await app.listHeld()).items).toMatchObject([
          {
            threadId: "t-b",
            reason: HoldReason.EffectOutcomeUnknown,
            unknownEffects: [{ name: "side-charge-action", mixed: { own: ["label"] } }],
          },
        ]);

        await app.liftHold({ threadId: "t-b" });
        // a sweep goes on with the lifted tree
        await until(clock, () => seen.receipts.length > 0, 5, 60);
        expect((await app.listHeld()).items).toEqual([]);
        expect(refunds()).toEqual([]);
        expect(seen.receipts).toEqual(["no refund"]);
      });

      test("a later node needs the refund: held at the undo, before anything else runs", async ({
        app,
      }) => {
        await run(app, BookedStart, "o7", "ok", "t-a");
        seen.isStuck = true;
        const held = await run(app, BookedStart, "o7", "ship fails", "t-b");

        expect(held).toMatchObject({
          status: "paused",
          isHeld: true,
          holdReason: HoldReason.RequiredInputMissing,
        });
        expect(refunds()).toEqual([]);
        expect(seen.stuck).toBe(0);
        expect(seen.receipts).toEqual([]);
      });

      test("two orders: the refund is judged by the order it reads, not by the other one", async ({
        app,
      }) => {
        // another execution paid the second order; the first is this one's own
        await run(app, ToldStart, "o1-next", "ok", "t-a");
        await run(app, TwoStart, "o1", "ship fails", "t-b");
        expect(refunds()).toEqual([]);

        // the other way round: the second is its own
        await run(app, ToldStart, "o2", "ok", "t-c");
        await run(app, TwoStart, "o2", "ship fails", "t-d");
        expect(refunds()).toEqual(["refund:o2-next"]);
      });

      test("the order whose refund was not asked for is undone when the execution fails after all", async ({
        app,
      }) => {
        await run(app, ToldStart, "o1-next", "ok", "t-a");
        await run(app, TwoStart, "o1", "all fails", "t-b").catch(() => undefined);

        expect(refunds()).toEqual(["refund:o1"]);
        expect((await app.listHeld()).items).toEqual([]);
      });

      dearTest(
        "the refund held back by the budget: the undo it owes is of the order it reads, and the side path goes on",
        async ({ app }) => {
          await run(app, ToldStart, "o1", "ok", "t-a");
          const other = await run(app, DearStart, "o1", "ok", "t-b");
          expect(other.status).toBe("finished");
          expect(refunds()).toEqual([]);

          const own = await run(app, DearStart, "o2", "ok", "t-c");
          expect(own.status).toBe("finished");
          expect(refunds()).toEqual(["refund:o2"]);
        },
      );

      test("a copy of the order is refunded: held when one payment is another's, else as before", async ({
        app,
      }) => {
        await run(app, ToldStart, "o1-next", "ok", "t-a");
        const held = await run(app, CopiedStart, "o1", "ship fails", "t-b");
        expect(held).toMatchObject({ isHeld: true, holdReason: HoldReason.EffectOutcomeUnknown });
        expect(refunds()).toEqual([]);

        const own = await run(app, CopiedStart, "o3", "ship fails", "t-c");
        expect(own.status).toBe("finished");
        expect(refunds()).toEqual(["refund:o3-next"]);
      });
    },
  );
}

const until = async (clock: VirtualClock, is: () => boolean, step = 1, most = 400) => {
  for (let i = 0; i < most && !is(); i += 1) await clock.advance(seconds(step));
};

const pair = testWith(applicationOf(true), { instances: 2, storage: "listed" });

describe("a loop of charges with an .onError beside the refund", () => {
  it("is refused at assembly with [flow.uncompensated-action]", () => {
    expect(() => analyseWorkflow(DearLoop)).toThrow(ConfigError.GraphRules);
    expect(() => analyseWorkflow(DearLoop)).toThrow("[flow.uncompensated-action]");
  });
});

describe("a restart between the failed charge and its refund", () => {
  for (const isForeign of [true, false])
    pair(
      isForeign ? "another execution's payment stays" : "its own payment is refunded once",
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("two instances");
        await first.ready();
        await second.ready();
        if (isForeign) {
          let isEnded = false;
          void run(first, ToldStart, "o7", "ok", "t-a").then(() => {
            isEnded = true;
          });
          await until(clock, () => isEnded);
        }
        seen.isStuck = true;
        void run(second, ToldStart, "o7", "charge fails", "t-b").catch(() => undefined);
        await until(clock, () => seen.stuck > 0);
        const closed = second.close({ timeout: seconds(2) });
        await clock.advance(seconds(2));
        await closed;
        await until(clock, () => seen.receipts.length > 0, 5, 60);

        expect(seen.receipts).toEqual([isForeign ? "no refund" : "o7"]);
        expect(refunds()).toEqual(isForeign ? [] : ["refund:o7"]);
      },
    );
});
