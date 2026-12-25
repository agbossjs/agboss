import { afterEach, describe, expect, vi } from "vitest";
import {
  Application,
  ExecutionHistoryRepository,
  FencedEffectRepository,
  HoldReason,
  OutboundCallRepository,
} from "../../src/index.js";
import { CompensationStatus } from "../../src/flow/compensation.js";
import { TestConcurrency, testWith, type TestApp } from "../../src/testing/index.js";
import { hours } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  FamilyStart,
  HeirsStart,
  JamStart,
  JoinStart,
  LoopStart,
  OnceStart,
  PAY_WORKFLOWS,
  QuorumStart,
  reopenShop,
  shop,
  SideStart,
  timesSent,
  TwiceStart,
  VoidedFirstStart,
  VoidedLastStart,
  type PayOrderDto,
  type PayStart,
} from "./fixtures/undone-effects.workflow.js";

/**
 * One payment, one refund (#1621). Several steps of an execution can get one effect under a business key, and other executions can
 * be given it: the undo that asks the store first is the only one that runs, none runs while another execution relies on the
 * effect, and nothing under a key whose undo has begun is given or sent again.
 */

sqliteFilePerTest();
afterEach(reopenShop);

const PAID = "charge:o7";

function applicationOf(isSqlite: boolean) {
  @Application({
    name: `pay-${isSqlite ? "sqlite" : "memory"}-application`,
    version: "1.0.0",
    workflows: [...PAY_WORKFLOWS],
    budgets: TEST_BUDGETS,
    retention: { executionRecords: hours(24) },
    ...(isSqlite ? { storage: sqliteTestStorage() } : {}),
  })
  class PayApplication {}
  return PayApplication;
}

const ORDER = { orderId: "o7", first: "pay", second: "pay", then: "fails" };

/** Runs the order on its thread; how it ended, in words. */
const run = (
  app: TestApp,
  start: PayStart,
  order: Partial<PayOrderDto> = {},
  threadId = "t-a",
): Promise<string> =>
  execute(app, start, { ...ORDER, ...order }, { threadId }).then(
    ({ status }) => status,
    (error: unknown) => `threw ${String((error as { code?: string }).code)}`,
  );

/** Waits for it, however long the first run of a process loads its modules. */
const turnsUntil = async (is: () => boolean): Promise<void> => {
  await vi.waitUntil(is, { timeout: 10_000, interval: 1 });
};

/** The undos of the only execution of the test, as its history keeps them. */
const undosOf = async (app: TestApp, executionId = "execution-1") => {
  const [kept] = await app.resolve(ExecutionHistoryRepository).findAllByExecutionId(executionId);
  return kept?.compensations ?? [];
};

/** The effects a person is asked about, of the held trees. */
const askedAbout = async (app: TestApp) =>
  (await app.listHeld()).items.map(({ reason, threadId, unknownEffects }) => ({
    reason,
    threadId,
    unknownEffects,
  }));

const HELD = { reason: HoldReason.EffectOutcomeUnknown, threadId: "t-a" };

for (const isSqlite of [false, true]) {
  const test = testWith(applicationOf(isSqlite), {
    concurrency: TestConcurrency.Real,
    storage: "listed",
  });

  describe(isSqlite ? "one payment, SQLite" : "one payment, in memory", () => {
    for (const word of ["pay", "write"])
      for (const [shape, start, first, last] of [
        ["two steps", TwiceStart, "pay-first-action", "pay-second-action"],
        ["one step in a loop", LoopStart, "pay-first-action", "pay-first-action"],
      ] as const)
        test(`${shape} got it (${word}): refunded once, the other undo is skipped and says why`, async ({
          app,
        }) => {
          await run(app, start, { first: word, second: word });

          expect(timesSent(PAID)).toBe(1);
          expect(timesSent("refund")).toBe(1);
          expect(await askedAbout(app)).toEqual([]);
          expect(await undosOf(app)).toMatchObject([
            {
              status: CompensationStatus.Skipped,
              compensated: { nodeId: last },
              skipped: {
                otherSteps: [
                  { name: "charge", undo: "pay-refund-action", step: first, visitNumber: 1 },
                ],
                others: [],
              },
            },
            { status: CompensationStatus.Compensated, compensated: { nodeId: first } },
          ]);
        });

    const NOT_ITS_OWN = {
      status: CompensationStatus.Skipped,
      skipped: { otherSteps: [], others: [{ name: "charge", executionId: "execution-1" }] },
    };

    for (const [how, start, order, skips] of [
      ["it fails", OnceStart, {}, 1],
      ["both steps of it got it, and it fails", TwiceStart, {}, 2],
      ["its children got it, and it fails", FamilyStart, {}, 2],
      ["a branch got it, and the join fails", JoinStart, { second: "jam" }, 1],
    ] as const)
      test(`another execution's payment, ${how}: no refund, nobody is asked, and the record says whose it is`, async ({
        app,
      }) => {
        expect(await run(app, OnceStart, { then: "ok" }, "t-first")).toBe("finished");
        await run(app, start, order);

        expect(timesSent(PAID)).toBe(1);
        expect(timesSent("refund")).toBe(0);
        expect(await askedAbout(app)).toEqual([]);
        const undos = await undosOf(app, "execution-2");
        expect(undos).toHaveLength(skips);
        for (const undo of undos) expect(undo).toMatchObject(NOT_ITS_OWN);
      });

    test("another execution's payment, it is cancelled: no refund, and the record says whose it is", async ({
      app,
    }) => {
      await run(app, OnceStart, { then: "ok" }, "t-first");
      const cancelled = run(app, OnceStart, { then: "waits" });
      await turnsUntil(() => shop.waiting.size === 1);
      await app.cancel("t-a");
      await cancelled;

      expect(timesSent("refund")).toBe(0);
      expect(await undosOf(app, "execution-2")).toMatchObject([NOT_ITS_OWN]);
    });

    test("another execution's payment, it finishes: the record has no undo", async ({ app }) => {
      await run(app, OnceStart, { then: "ok" }, "t-first");
      expect(await run(app, OnceStart, { then: "ok" })).toBe("finished");

      expect(await undosOf(app, "execution-2")).toEqual([]);
    });

    test("the first step paid, then failed; the second got it: refunded once", async ({ app }) => {
      await run(app, JamStart, { first: "pay+jam" });

      expect(shop.given).toContain("execution-1 pay-second-action pay replayed");
      expect(timesSent("refund")).toBe(1);
      expect(await askedAbout(app)).toEqual([]);
    });

    for (const word of ["pay", "write"])
      test(`the first step paid, then failed; two later ones got it, and it is cancelled (${word}): refunded once, through the first of them`, async ({
        app,
      }) => {
        const order = { first: `${word}+jam`, second: word, then: "waits" };
        const cancelled = run(app, HeirsStart, order);
        await turnsUntil(() => shop.waiting.size === 1);
        await app.cancel("t-a");
        await cancelled;

        expect(shop.given.filter((one) => one.endsWith(" replayed"))).toHaveLength(2);
        expect([timesSent("charge:"), timesSent("refund"), timesSent("void")]).toEqual([1, 1, 0]);
        expect(await askedAbout(app)).toEqual([]);
        expect(await undosOf(app)).toMatchObject([
          {
            status: CompensationStatus.Skipped,
            compensated: { nodeId: "pay-voided-action" },
            skipped: { otherSteps: [{ name: "charge", step: "pay-second-action" }] },
          },
          {
            status: CompensationStatus.Compensated,
            compensated: { nodeId: "pay-second-action" },
          },
        ]);
      });

    test("the step that was given it again has an effect of its own beside it: one refund, and a person is asked about its own", async ({
      app,
    }) => {
      await run(app, TwiceStart, { second: "pay+own" });

      expect(timesSent("refund")).toBe(1);
      expect(await askedAbout(app)).toMatchObject([
        {
          ...HELD,
          unknownEffects: [
            {
              name: "pay-second-action",
              mixed: {
                own: ["label"],
                otherSteps: [{ name: "charge", step: "pay-first-action", visitNumber: 1 }],
              },
            },
          ],
        },
      ]);
    });

    for (const own of ["own", "note"])
      test(`the step that paid has an effect of its own beside it (${own}): its undo runs once, nobody is asked`, async ({
        app,
      }) => {
        await run(app, TwiceStart, { first: `pay+${own}` });

        expect(timesSent("refund")).toBe(1);
        expect(await askedAbout(app)).toEqual([]);
      });

    for (const [start, ran, not] of [
      [VoidedLastStart, "refund", "void"],
      [VoidedFirstStart, "void", "refund"],
    ] as const)
      test(`two steps with different undo actions, the ${ran} is of the one that paid: only that one runs`, async ({
        app,
      }) => {
        await run(app, start);

        expect(timesSent(ran)).toBe(1);
        expect(timesSent(not)).toBe(0);
        expect(await askedAbout(app)).toEqual([]);
      });

    test("refunded on the side path, then everything fails: refunded once", async ({ app }) => {
      await run(app, SideStart, { then: "all fails" });

      expect(timesSent("refund")).toBe(1);
      expect(await askedAbout(app)).toEqual([]);
    });

    test("a declined key of an execution that ends well works for the next one", async ({
      app,
    }) => {
      expect(await run(app, TwiceStart, { first: "pay+gift", then: "ok" })).toBe("finished");
      shop.isGiftDeclined = false;

      expect(await run(app, OnceStart, { orderId: "o7", first: "gift", then: "ok" }, "t-b")).toBe(
        "finished",
      );
      expect(timesSent("gift:o7")).toBe(2);
    });

    test("a declined key whose step was undone is refused, nothing is sent", async ({ app }) => {
      await run(app, OnceStart, { first: "pay+gift" });
      expect(timesSent("refund")).toBe(1);
      shop.isGiftDeclined = false;

      await run(app, OnceStart, { first: "gift", then: "ok" }, "t-b");

      expect(shop.refused).toEqual(["execution-2 pay-first-action gift idempotency.effect-undone"]);
      expect(timesSent("gift:o7")).toBe(1);
    });

    test("a call nobody knows the end of: its step is left to a person, the one before is refunded once", async ({
      app,
    }) => {
      await run(app, TwiceStart, { second: "doubt" });

      expect(timesSent("refund")).toBe(1);
      expect(await askedAbout(app)).toMatchObject([HELD]);
    });

    for (const word of ["pay", "write"])
      test(`another execution was given it before the undo (${word}): no refund, a person is asked and told which`, async ({
        app,
      }) => {
        const a = run(app, OnceStart, {
          first: `${word}+gift`,

          then: "waits",
        });
        await turnsUntil(() => shop.waiting.size === 1);
        const b = { first: word, then: "ok" };
        expect(await run(app, OnceStart, b, "t-b")).toBe("finished");
        shop.waiting.get("execution-1")?.();
        await a;

        expect(timesSent("refund")).toBe(0);
        expect(await askedAbout(app)).toMatchObject([
          {
            ...HELD,
            unknownEffects: [
              {
                name: "pay-first-action",
                mixed: {
                  own: ["charge"],
                  reliedOn: [{ name: "charge", executionIds: ["execution-2"] }],
                },
              },
            ],
          },
        ]);

        await app.liftHold({ threadId: "t-a" });
        expect(timesSent("refund")).toBe(0);
        expect(await askedAbout(app)).toEqual([]);
        // nobody new is given it, and the declined card of the step that was not undone still works
        await run(app, OnceStart, b, "t-c");
        expect(shop.refused).toEqual([
          `execution-3 pay-first-action ${word} idempotency.effect-undone`,
        ]);
        shop.isGiftDeclined = false;
        const gift = { first: "gift", then: "ok" };
        expect(await run(app, OnceStart, gift, "t-d")).toBe("finished");
      });

    for (const [word, storeOf] of [
      ["pay", (app: TestApp) => app.resolve(OutboundCallRepository)],
      ["write", (app: TestApp) => app.resolve(FencedEffectRepository)],
    ] as const)
      test(`its record expired before the undo (${word}): no refund, a person is asked`, async ({
        app,
      }) => {
        const a = run(app, OnceStart, { first: word, then: "waits" });
        await turnsUntil(() => shop.waiting.size === 1);
        await storeOf(app).deleteExpired(new Date("2999-01-01T00:00:00Z"));
        shop.waiting.get("execution-1")?.();
        await a;

        expect(timesSent("refund")).toBe(0);
        expect(await askedAbout(app)).toMatchObject([
          { ...HELD, unknownEffects: [{ mixed: { own: ["charge"], expired: ["charge"] } }] },
        ]);
      });

    test("two children of one tree got it and the tree fails: refunded once", async ({ app }) => {
      await run(app, FamilyStart);

      expect(timesSent(PAID)).toBe(1);
      expect(timesSent("refund")).toBe(1);
      expect(await askedAbout(app)).toEqual([]);
    });

    test("two children of one tree got it and the tree is cancelled: refunded once", async ({
      app,
    }) => {
      const a = run(app, FamilyStart, { then: "waits" });
      await turnsUntil(() => shop.waiting.size === 1);
      await app.cancel("t-a");
      await a;

      expect(timesSent("refund")).toBe(1);
      expect(await askedAbout(app)).toEqual([]);
    });

    test("the join undoes the child that paid while the other one goes on with it: no refund, a person is asked", async ({
      app,
    }) => {
      await run(app, QuorumStart, { second: "waitPaid+pay", then: "ok" });

      expect(timesSent("refund")).toBe(0);
      expect(await askedAbout(app)).toMatchObject([
        { ...HELD, unknownEffects: [{ mixed: { reliedOn: [{ name: "charge" }] } }] },
      ]);
    });
  });
}
