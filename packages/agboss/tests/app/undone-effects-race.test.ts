import { afterEach, describe, expect, vi } from "vitest";
import {
  Application,
  HoldReason,
  SqliteFencedEffectRepository,
  SqliteOutboundCallRepository,
} from "../../src/index.js";
import { InMemoryFencedEffectRepository } from "../../src/infrastructure/in-memory-fenced-effect.repository.js";
import { InMemoryOutboundCallRepository } from "../../src/infrastructure/in-memory-outbound-call.repository.js";
import { TestConcurrency, testWith, type TestApp } from "../../src/testing/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  PAY_WORKFLOWS,
  reopenShop,
  shop,
  timesSent,
  OnceStart,
  type PayOrderDto,
} from "./fixtures/undone-effects.workflow.js";

/**
 * One execution is given a payment while the one that made it takes it back (#1621): whichever the store hears first wins.
 * Either the payment is relied on and stays, or it is refunded and nobody is given it: never both, never neither.
 */

sqliteFilePerTest();
afterEach(() => {
  vi.restoreAllMocks();
  reopenShop();
});

function applicationOf(isSqlite: boolean) {
  @Application({
    name: `pay-race-${isSqlite ? "sqlite" : "memory"}-application`,
    version: "1.0.0",
    workflows: [...PAY_WORKFLOWS],
    budgets: TEST_BUDGETS,
    ...(isSqlite ? { storage: sqliteTestStorage() } : {}),
  })
  class PayRaceApplication {}
  return PayRaceApplication;
}

/** Runs an order; how it ended, in words. */
const run = (app: TestApp, order: Partial<PayOrderDto>, threadId: string): Promise<string> =>
  execute(
    app,
    OnceStart,
    { orderId: "o7", first: "pay", second: "-", then: "ok", ...order },
    { threadId },
  ).then(
    ({ status }) => status,
    (error: unknown) => `threw ${String((error as { code?: string }).code)}`,
  );

/** Waits for it, however long the first run of a process loads its modules. */
const turnsUntil = async (is: () => boolean): Promise<void> => {
  await vi.waitUntil(is, { timeout: 10_000, interval: 1 });
};
const turns = async (count: number): Promise<void> => {
  for (let turn = 0; turn < count; turn += 1) await new Promise(setImmediate);
};

type Method = "relyOn" | "markUndoBegun";
type Methods = Record<Method, (...args: unknown[]) => Promise<unknown>>;
type Real = () => Promise<unknown>;

/** The store's method, its first call answered by `first`, which is given the real one. */
function firstCall(
  store: { readonly prototype: object },
  method: Method,
  first: (real: Real) => Promise<unknown>,
): { count: number } {
  const called = { count: 0 };
  const methods = store.prototype as Methods;
  const real = methods[method];
  vi.spyOn(methods, method).mockImplementation(async function (this: unknown, ...args) {
    called.count += 1;
    const doing: Real = () => real.apply(this, args);
    return called.count === 1 ? first(doing) : doing();
  });
  return called;
}

const heldOf = async (app: TestApp) =>
  (await app.listHeld()).items.map(({ reason, threadId, unknownEffects }) => ({
    reason,
    threadId,
    unknownEffects,
  }));
const heldFor = (executionIds: readonly string[]) => [
  {
    reason: HoldReason.EffectOutcomeUnknown,
    threadId: "t-a",
    unknownEffects: [{ mixed: { reliedOn: [{ name: "charge", executionIds }] } }],
  },
];

for (const isSqlite of [false, true]) {
  const test = testWith(applicationOf(isSqlite), {
    concurrency: TestConcurrency.Real,
    storage: "listed",
  });
  const calls = isSqlite ? SqliteOutboundCallRepository : InMemoryOutboundCallRepository;
  const effects = isSqlite ? SqliteFencedEffectRepository : InMemoryFencedEffectRepository;

  describe(
    isSqlite ? "given and taken back at once, SQLite" : "given and taken back at once, in memory",
    () => {
      for (const [word, store] of [
        ["pay", calls],
        ["write", effects],
      ] as const) {
        test(`${word}: the undo is heard first: refunded, and the other is refused before it is given anything`, async ({
          app,
        }) => {
          const a = run(app, { first: word, then: "waits" }, "t-a");
          await turnsUntil(() => shop.waiting.size === 1);
          let goOn = (): void => undefined;
          const gate = new Promise<void>((resolve) => {
            goOn = resolve;
          });
          const asked = firstCall(store, "relyOn", (real) => gate.then(real));
          const b = run(app, { first: word }, "t-b");
          await turnsUntil(() => asked.count === 1);
          shop.waiting.get("execution-1")?.();
          await a;
          expect(timesSent("refund")).toBe(1);
          goOn();

          expect(await b).not.toBe("finished");
          expect(shop.refused).toEqual([
            `execution-2 pay-first-action ${word} idempotency.effect-undone`,
          ]);
          expect(shop.given).toHaveLength(1);
          expect(timesSent("refund")).toBe(1);
          expect(await heldOf(app)).toEqual([]);
        });

        test(`${word}: the other is heard first, while the undo is on its way to the store: no refund`, async ({
          app,
        }) => {
          const a = run(app, { first: word, then: "waits" }, "t-a");
          await turnsUntil(() => shop.waiting.size === 1);
          firstCall(store, "markUndoBegun", async (real) => {
            expect(await run(app, { first: word }, "t-b")).toBe("finished");
            return real();
          });
          shop.waiting.get("execution-1")?.();
          await a;

          expect(timesSent("refund")).toBe(0);
          expect(await heldOf(app)).toMatchObject(heldFor(["execution-2"]));
        });

        test(`${word}: the store wrote that the other relies on it, but its answer was lost: no refund`, async ({
          app,
        }) => {
          const a = run(app, { first: word, then: "waits" }, "t-a");
          await turnsUntil(() => shop.waiting.size === 1);
          firstCall(store, "relyOn", async (real) => {
            await real();
            throw new Error("connection reset");
          });
          expect(await run(app, { first: word }, "t-b")).not.toBe("finished");
          expect(shop.given).toHaveLength(1);
          shop.waiting.get("execution-1")?.();
          await a;

          // whether it was used is not known: the safe side is that it was
          expect(timesSent("refund")).toBe(0);
          expect(await heldOf(app)).toMatchObject(heldFor(["execution-2"]));
        });

        test(`${word}: two others were given it: the hold names both`, async ({ app }) => {
          const a = run(app, { first: word, then: "waits" }, "t-a");
          await turnsUntil(() => shop.waiting.size === 1);
          expect(await run(app, { first: word }, "t-b")).toBe("finished");
          expect(await run(app, { first: word }, "t-c")).toBe("finished");
          shop.waiting.get("execution-1")?.();
          await a;

          expect(timesSent("refund")).toBe(0);
          expect(await heldOf(app)).toMatchObject(heldFor(["execution-2", "execution-3"]));
        });

        test(`${word}: round after round at the same moment: refunded or given, never both and never neither`, async ({
          app,
        }) => {
          for (let round = 1; round <= 12; round += 1) {
            const orderId = `o${String(round)}`;
            const before = timesSent("refund");
            const a = run(app, { orderId, first: word, then: "waits" }, `t-a${orderId}`);
            await turnsUntil(() => shop.waiting.size === round);
            const goOn = [...shop.waiting.values()].at(-1);
            const b = turns(round % 4).then(() =>
              run(app, { orderId, first: word }, `t-b${orderId}`),
            );
            await turns(round % 3);
            goOn?.();
            const [, ended] = await Promise.all([a, b]);

            expect([ended === "finished", timesSent("refund") - before]).toEqual(
              ended === "finished" ? [true, 0] : [false, 1],
            );
            expect(timesSent(`charge:${orderId}`)).toBe(1);
          }
        });
      }

      test("the other joined the payment while it was being made: it relies on it, no refund", async ({
        app,
      }) => {
        shop.isSlow = true;
        const a = run(app, { then: "waits" }, "t-a");
        await turnsUntil(() => shop.answers.length === 1);
        const b = run(app, {}, "t-b");
        await turnsUntil(() => shop.asked === 2);
        await turns(20);
        shop.isSlow = false;
        shop.answers[0]?.();
        expect(await b).toBe("finished");
        expect(shop.given).toContain("execution-2 pay-first-action pay joined");
        await turnsUntil(() => shop.waiting.size === 1);
        shop.waiting.get("execution-1")?.();
        await a;

        expect(timesSent("charge:")).toBe(1);
        expect(timesSent("refund")).toBe(0);
        expect(await heldOf(app)).toMatchObject(heldFor(["execution-2"]));
      });

      test("the other joined it, and the undo was heard before its note: refused, though it had waited for the answer", async ({
        app,
      }) => {
        shop.isSlow = true;
        const a = run(app, { then: "fails" }, "t-a");
        await turnsUntil(() => shop.answers.length === 1);
        let goOn = (): void => undefined;
        const gate = new Promise<void>((resolve) => {
          goOn = resolve;
        });
        firstCall(calls, "relyOn", (real) => gate.then(real));
        const b = run(app, {}, "t-b");
        await turnsUntil(() => shop.asked === 2);
        await turns(20);
        shop.isSlow = false;
        shop.answers[0]?.();
        await a;
        expect(timesSent("refund")).toBe(1);
        goOn();

        expect(await b).not.toBe("finished");
        expect(shop.refused).toEqual([
          "execution-2 pay-first-action pay idempotency.effect-undone",
        ]);
        expect(timesSent("charge:")).toBe(1);
      });
    },
  );
}
