import { afterEach, describe, expect } from "vitest";
import {
  Action,
  Application,
  ExecutionContext,
  HoldReason,
  Idempotency,
  OutboundRecovery,
  Reconciliation,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { Text } from "../../src/dto/index.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import { days, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

/**
 * A step with an effect of its own beside one another execution made (#1621): its undo action would undo both, so it does not
 * run. When the execution fails, everything else is undone and the tree is held, naming the step and its own effect, until a
 * person has looked.
 */

sqliteFilePerTest();

/** What the payment system and the shop saw, in order. */
const sent: string[] = [];
afterEach(() => {
  sent.length = 0;
});

class NoStockError extends Error {}

class OrderDto {
  @Text({ prompt: "the order" }) orderId!: string;
  @Text({ prompt: "ok or fails" }) then!: string;
}

const base = {
  effect: "idempotent",
  timeout: seconds(60),
  input: { order: OrderDto },
  deps: [Idempotency, ExecutionContext],
} as const;

const noted = (idempotency: Idempotency, name: string, key: string): Promise<unknown> =>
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
      sent.push(key);
      return Promise.resolve({ id: key });
    },
  });

@Action({ ...base, name: "release-action", description: "Releases the stock" })
class Release {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  async execute(_input: { order: OrderDto }): Promise<void> {
    await noted(this.idempotency, "release", `release:${this.context.executionId}`);
  }
}

@Action({
  ...base,
  name: "reserve-action",
  description: "Reserves the stock",
  compensateWith: Release,
})
class Reserve {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  async execute(_input: { order: OrderDto }): Promise<void> {
    await noted(this.idempotency, "reserve", `reserve:${this.context.executionId}`);
  }
}

@Action({ ...base, name: "refund-action", description: "Refunds and voids the label" })
class Refund {
  constructor(
    private readonly idempotency: Idempotency,
    readonly context: ExecutionContext,
  ) {}
  async execute({ order }: { order: OrderDto }): Promise<void> {
    await noted(this.idempotency, "refund", `refund:${order.orderId}`);
  }
}

@Action({
  ...base,
  name: "charge-action",
  description: "Charges the order and prints a label",
  compensateWith: Refund,
})
class Charge {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  async execute({ order }: { order: OrderDto }): Promise<void> {
    await noted(this.idempotency, "charge", `charge:${order.orderId}`);
    await noted(this.idempotency, "label", `label:${this.context.executionId}`);
  }
}

@Action({
  name: "ship-action",
  description: "Ships or fails",
  effect: "read-only",
  timeout: seconds(60),
  input: { order: OrderDto },
  output: OrderDto,
})
class Ship {
  execute({ order }: { order: OrderDto }): Promise<OrderDto> {
    if (order.then === "fails") return Promise.reject(new NoStockError("nothing to ship"));
    return Promise.resolve(order);
  }
}

@WorkflowStart({ name: "mixed-workflow-start", description: "An order", input: OrderDto })
class MixedStart {}
@WorkflowFinish({ name: "mixed-workflow-finish", description: "Shipped", output: OrderDto })
class MixedFinish {}
@Workflow({
  name: "mixed-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(MixedStart).toAction(Reserve).toAction(Charge).toAction(Ship).toFinish(MixedFinish),
  ],
})
class Mixed {}

function applicationOf(isSqlite: boolean) {
  @Application({
    name: `mixed-${isSqlite ? "sqlite" : "memory"}-application`,
    version: "1.0.0",
    workflows: [Mixed],
    budgets: TEST_BUDGETS,
    ...(isSqlite ? { storage: sqliteTestStorage() } : {}),
  })
  class MixedApplication {}
  return MixedApplication;
}

/** Runs the order on its thread; gives how it ended, in words. */
const run = (app: TestApp, then: string, threadId: string): Promise<string> =>
  execute(app, MixedStart, { orderId: "o7", then }, { threadId }).then(
    ({ status }) => status,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

const count = (prefix: string): number => sent.filter((one) => one.startsWith(prefix)).length;

for (const isSqlite of [false, true]) {
  const test = testWith(applicationOf(isSqlite), { storage: "listed" });

  describe(isSqlite ? "a mixed step, SQLite" : "a mixed step, in memory", () => {
    test("nothing happens when the execution succeeds", async ({ app }) => {
      expect(await run(app, "ok", "t-a")).toBe("finished");
      expect(await run(app, "ok", "t-b")).toBe("finished");
      expect(count("charge:")).toBe(1);
      expect((await app.listHeld()).items).toEqual([]);
    });

    test("a failure undoes the others and holds the tree until a person has looked", async ({
      app,
    }) => {
      expect(await run(app, "ok", "t-a")).toBe("finished");
      await run(app, "fails", "t-b");

      expect(count("charge:")).toBe(1);
      expect(count("refund:")).toBe(0);
      expect(count("release:")).toBe(1);
      const { items } = await app.listHeld();
      expect(items).toMatchObject([
        {
          threadId: "t-b",
          reason: HoldReason.EffectOutcomeUnknown,
          unknownEffects: [
            {
              name: "charge-action",
              mixed: { own: ["label"], others: [{ name: "charge", executionId: "execution-1" }] },
            },
          ],
        },
      ]);

      await app.liftHold({ threadId: "t-b" });
      expect((await app.listHeld()).items).toEqual([]);
      expect(count("refund:")).toBe(0);
      expect(count("release:")).toBe(1);
      // the thread is free again, and the payment is still the one A made
      expect(await run(app, "ok", "t-b")).toBe("finished");
      expect(count("charge:")).toBe(1);
    });
  });
}
