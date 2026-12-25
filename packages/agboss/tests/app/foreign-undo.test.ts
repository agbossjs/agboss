/**
 * Whose work an automatic undo undoes (#1621). Execution A charges an order under a business key; execution B, a plain one, is
 * answered by A's record and then fails or is cancelled: A's payment stays. What B sent itself is B's to undo, also when the
 * record was first written by A (A was declined, B sent the next attempt), and also after another instance took B over.
 */
import { afterEach, describe, expect, vi } from "vitest";
import {
  Action,
  Application,
  ExecutionContext,
  Idempotency,
  OutboundRecovery,
  Reconciliation,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { Text } from "../../src/dto/index.js";
import { TestConcurrency, testWith, type TestApp } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { days, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

sqliteFilePerTest();
const fresh = () => ({
  sent: [] as string[],
  seen: [] as string[],
  refuses: false,
  gate: undefined as Promise<void> | undefined,
  hangsAfterCharge: false,
  hung: 0,
  waiting: 0,
});
const s = fresh();
afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(s, fresh());
});
const aborted = (signal: AbortSignal) =>
  new Promise<never>((_r, reject) => {
    if (signal.aborted) reject(signal.reason as Error);
    signal.addEventListener("abort", () => {
      reject(signal.reason as Error);
    });
  });

class NoStockError extends Error {}
class OrderDto {
  @Text({ prompt: "the order" }) orderId!: string;
  @Text({ prompt: "send or run" }) via!: string;
  @Text({ prompt: "ok, fails or waits" }) then!: string;
}
const base = {
  effect: "idempotent",
  timeout: seconds(60),
  input: { order: OrderDto },
  deps: [Idempotency, ExecutionContext],
} as const;

async function charged(
  idempotency: Idempotency,
  context: ExecutionContext,
  order: OrderDto,
): Promise<void> {
  const { orderId, via } = order;
  const key = `charge:${orderId}`;
  const outcome =
    via === "run"
      ? await idempotency.runOnce({
          name: "charge",
          key,
          fingerprint: { orderId },
          ttl: days(2),
          execute: () => {
            s.sent.push("charge");
            return { id: orderId };
          },
        })
      : await idempotency.sendOnce({
          name: "charge",
          key,
          target: "payments",
          request: { orderId },
          timeout: seconds(20),
          ttl: days(2),
          isDefiniteFailure: () => true,
          recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
            Promise.resolve(Reconciliation.unknown("?")),
          ),
          send: async () => {
            if (s.refuses) {
              s.refuses = false;
              throw new Error("card declined");
            }
            s.sent.push("charge");
            await s.gate;
            return { id: orderId };
          },
        });
  s.seen.push(
    `${context.executionId} ${context.step.nodeId} ${outcome.status} from ${outcome.replayedFrom?.executionId ?? "-"}`,
  );
  if (s.hangsAfterCharge) {
    s.hangsAfterCharge = false;
    s.hung += 1;
    await aborted(context.signal);
  }
}
@Action({ ...base, name: "refund-action", description: "Refunds" })
class Refund {
  constructor(
    private readonly idempotency: Idempotency,
    readonly context: ExecutionContext,
  ) {}
  async execute({ order }: { order: OrderDto }): Promise<void> {
    const { orderId } = order;
    await this.idempotency.sendOnce({
      name: "refund",
      key: `refund:${orderId}`,
      target: "payments",
      request: { orderId },
      timeout: seconds(10),
      ttl: days(2),
      recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
        Promise.resolve(Reconciliation.unknown("?")),
      ),
      send: () => {
        s.sent.push("refund");
        return Promise.resolve({ id: orderId });
      },
    });
  }
}
@Action({ ...base, name: "charge-action", description: "Charges", compensateWith: Refund })
class Charge {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  execute({ order }: { order: OrderDto }): Promise<void> {
    return charged(this.idempotency, this.context, order);
  }
}
@Action({
  ...base,
  name: "charge-again-action",
  description: "Charges the same order again",
  compensateWith: Refund,
})
class ChargeAgain {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  execute({ order }: { order: OrderDto }): Promise<void> {
    return charged(this.idempotency, this.context, order);
  }
}
@Action({
  ...base,
  effect: "read-only",
  deps: [ExecutionContext],
  name: "ship-action",
  description: "Ships, fails or waits",
  output: OrderDto,
})
class Ship {
  constructor(private readonly context: ExecutionContext) {}
  async execute({ order }: { order: OrderDto }): Promise<OrderDto> {
    if (order.then === "fails") throw new NoStockError("nothing to ship");
    if (order.then === "waits") {
      s.waiting += 1;
      await aborted(this.context.signal);
    }
    return { orderId: order.orderId, via: order.via, then: "shipped" };
  }
}
@WorkflowStart({
  name: "foreign-undo-one-workflow-start",
  description: "An order",
  input: OrderDto,
})
class OneStart {}
@WorkflowFinish({
  name: "foreign-undo-one-workflow-finish",
  description: "Shipped",
  output: OrderDto,
})
class OneFinish {}
@Workflow({
  name: "foreign-undo-one-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(OneStart).toAction(Charge).toAction(Ship).toFinish(OneFinish)],
})
class One {}
@WorkflowStart({
  name: "foreign-undo-two-workflow-start",
  description: "An order",
  input: OrderDto,
})
class TwoStart {}
@WorkflowFinish({
  name: "foreign-undo-two-workflow-finish",
  description: "Shipped",
  output: OrderDto,
})
class TwoFinish {}
@Workflow({
  name: "foreign-undo-two-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(TwoStart).toAction(Charge).toAction(ChargeAgain).toAction(Ship).toFinish(TwoFinish),
  ],
})
class Two {}
function applicationOf(isSqlite: boolean) {
  @Application({
    name: `foreign-undo-${isSqlite ? "sqlite" : "memory"}-application`,
    version: "1.0.0",
    workflows: [One, Two],
    budgets: TEST_BUDGETS,
    ...(isSqlite ? { storage: sqliteTestStorage() } : {}),
  })
  class ForeignApplication {}
  return ForeignApplication;
}
type Order = Omit<OrderDto, "orderId">;
const begun = (
  app: TestApp,
  start: typeof OneStart | typeof TwoStart,
  order: Order,
  threadId: string,
) =>
  execute(app, start, { orderId: "o7", ...order }, { threadId }).then(
    ({ status }) => status,
    (error: unknown) =>
      `threw ${String((error as { code?: string }).code)} ${(error as Error).message.slice(0, 120)}`,
  );
const until = async (clock: VirtualClock, is: () => boolean, step = 1, most = 400) => {
  for (let i = 0; i < most && !is(); i += 1) await clock.advance(seconds(step));
};
const turns = async (is: () => boolean) => {
  for (let i = 0; i < 20000 && !is(); i += 1) await new Promise(setImmediate);
};
const refunds = () => s.sent.filter((one) => one === "refund").length;

for (const isSqlite of [false, true]) {
  const single = testWith(applicationOf(isSqlite), {
    concurrency: TestConcurrency.Real,
    storage: "listed",
  });
  describe(isSqlite ? "SQLite" : "in memory", () => {
    for (const via of ["send", "run"])
      for (const then of ["fails", "waits"])
        single(
          `foreign, ${via}Once, B ${then === "waits" ? "is cancelled" : then}: A's payment stays`,
          async ({ app }) => {
            const a = await begun(app, OneStart, { via, then: "ok" }, "t-a");
            const run = begun(app, OneStart, { via, then }, "t-b");
            if (then === "waits") {
              await turns(() => s.waiting > 0);
              await app.cancel("t-b");
            }
            await run;
            expect(a).toBe("finished");
            expect(s.sent.filter((one) => one === "charge")).toHaveLength(1);
            expect(s.seen[1]).toContain("replayed from execution-1");
            expect(refunds()).toBe(0);
          },
        );
    single(
      "joined: B waits on A's call in flight, then fails: A's payment stays",
      async ({ app }) => {
        let open = (): void => undefined;
        s.gate = new Promise((resolve) => {
          open = resolve;
        });
        const a = begun(app, OneStart, { via: "send", then: "ok" }, "t-a");
        await turns(() => s.sent.length > 0);
        const b = begun(app, OneStart, { via: "send", then: "fails" }, "t-b");
        for (let i = 0; i < 300; i += 1) await new Promise(setImmediate);
        open();
        await Promise.all([a, b]);
        expect(s.seen.some((one) => one.includes(" joined "))).toBe(true);
        expect(refunds()).toBe(0);
      },
    );
    single("guard: two steps of one execution under one key: refunded once", async ({ app }) => {
      await begun(app, TwoStart, { via: "send", then: "fails" }, "t-b");
      expect(refunds()).toBe(1);
    });
    single(
      "guard: A was declined, B sent the next attempt itself and fails: refunded once",
      async ({ app }) => {
        s.refuses = true;
        await begun(app, OneStart, { via: "send", then: "ok" }, "t-a");
        await begun(app, OneStart, { via: "send", then: "fails" }, "t-b");
        expect(s.sent[0]).toBe("charge");
        expect(refunds()).toBe(1);
      },
    );
  });
}
const pair = testWith(applicationOf(true), { instances: 2, storage: "listed" });
describe("guard: B taken over by another instance right after its charge", () => {
  for (const wasDeclined of [false, true])
    pair(
      `${wasDeclined ? "the record first written by A, declined" : "B's own record"}: refunded once`,
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined)
          throw new Error("two instances were asked for");
        await first.ready();
        await second.ready();
        if (wasDeclined) {
          s.refuses = true;
          let isEnded = false;
          void begun(first, OneStart, { via: "send", then: "ok" }, "t-a").then(() => {
            isEnded = true;
          });
          await until(clock, () => isEnded);
        }
        s.hangsAfterCharge = true;
        void begun(second, OneStart, { via: "send", then: "fails" }, "t-b");
        await until(clock, () => s.hung > 0);
        const closed = second.close({ timeout: seconds(2) });
        await clock.advance(seconds(2));
        await closed;
        await until(clock, () => refunds() > 0, 5, 60);
        expect(s.sent.filter((one) => one === "charge")).toHaveLength(1);
        expect(s.seen.length).toBeGreaterThan(1);
        expect(refunds()).toBe(1);
      },
    );
});
