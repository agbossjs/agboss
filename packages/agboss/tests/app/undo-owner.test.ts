import { afterEach, describe, expect } from "vitest";
import { Application, ExecutionHistoryRepository, HoldReason } from "../../src/index.js";
import { CompensationStatus } from "../../src/flow/compensation.js";
import { TestConcurrency, testWith, type TestApp } from "../../src/testing/index.js";
import { hours } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  BesideStart,
  BranchStart,
  JamBranchStart,
  LoopChargesStart,
  OrderedStart,
  OWNER_WORKFLOWS,
  PlainJoinStart,
  PlainParentStart,
  PlainStart,
  resetRounds,
  rounds,
  RoundsStart,
  SettledStart,
  StandingStart,
  WinnerStart,
  type OwnerStart,
} from "./fixtures/undo-owner.workflow.js";
import {
  OnceStart,
  PAY_WORKFLOWS,
  reopenShop,
  timesSent,
  type PayOrderDto,
  type PayStart,
} from "./fixtures/undone-effects.workflow.js";

/**
 * An undo acts on the charge its own visit made (#1621): a payment belongs to one visit of one execution. A visit that was given
 * it again owes nothing, an earlier or a later one is never undone in its place, and a part of an execution is not undone under
 * a visit of it that still stands.
 */

sqliteFilePerTest();
afterEach(() => {
  reopenShop();
  resetRounds();
});

function applicationOf(isSqlite: boolean) {
  @Application({
    name: `owner-${isSqlite ? "sqlite" : "memory"}-application`,
    version: "1.0.0",
    workflows: [...PAY_WORKFLOWS, ...OWNER_WORKFLOWS],
    budgets: TEST_BUDGETS,
    retention: { executionRecords: hours(24) },
    ...(isSqlite ? { storage: sqliteTestStorage() } : {}),
  })
  class OwnerApplication {}
  return OwnerApplication;
}

const ORDER = { orderId: "o7", first: "pay", second: "pay", then: "fails" };

const run = (
  app: TestApp,
  start: OwnerStart | PayStart,
  order: Partial<PayOrderDto> = {},
  threadId = "t-a",
): Promise<string> =>
  execute(app, start, { ...ORDER, ...order }, { threadId }).then(
    ({ status }) => status,
    (error: unknown) => `threw ${String((error as { code?: string }).code)}`,
  );

/** Another execution pays the order first. */
const paidBefore = async (app: TestApp): Promise<void> => {
  expect(await run(app, OnceStart, { then: "ok" }, "t-first")).toBe("finished");
};

const undosOf = async (app: TestApp, executionId = "execution-1") => {
  const [kept] = await app.resolve(ExecutionHistoryRepository).findAllByExecutionId(executionId);
  return kept?.compensations ?? [];
};

const heldEffects = async (app: TestApp) =>
  (await app.listHeld()).items.map(({ reason, unknownEffects }) => ({ reason, unknownEffects }));

for (const isSqlite of [false, true]) {
  const test = testWith(applicationOf(isSqlite), {
    concurrency: TestConcurrency.Real,
    storage: "listed",
  });

  describe(isSqlite ? "whose payment, SQLite" : "whose payment, in memory", () => {
    test("another execution's payment, the refund visited twice: skipped both times", async ({
      app,
    }) => {
      await paidBefore(app);
      rounds.refunds = 2;

      expect(await run(app, RoundsStart)).toBe("finished");
      expect(timesSent("refund")).toBe(0);
    });

    test("an own effect beside it, the refund visited again after a person lifted the hold: still skipped", async ({
      app,
    }) => {
      await paidBefore(app);
      rounds.refunds = 2;
      await run(app, RoundsStart, { first: "pay+own" });
      expect(await heldEffects(app)).toMatchObject([
        {
          reason: HoldReason.EffectOutcomeUnknown,
          unknownEffects: [{ mixed: { own: ["label"] } }],
        },
      ]);

      await app.liftHold({ threadId: "t-a" });

      expect(timesSent("refund")).toBe(0);
      expect(await heldEffects(app)).toEqual([]);
    });

    test("two payments of one order, unwound by the framework: each is refunded once", async ({
      app,
    }) => {
      rounds.charges = 2;
      await run(app, LoopChargesStart, { first: "part", second: "part", then: "all fails" });

      expect(timesSent("charge:o7:")).toBe(2);
      expect(timesSent("refund")).toBe(2);
      expect(await heldEffects(app)).toEqual([]);
    });

    test("a step got its own payment again on its second visit, unwound by the framework: one refund, nobody is asked", async ({
      app,
    }) => {
      rounds.charges = 2;
      await run(app, LoopChargesStart, { then: "all fails" });

      expect(timesSent("refund")).toBe(1);
      expect(await heldEffects(app)).toEqual([]);
    });

    for (const [word, whose] of [
      ["pay+jam", "another execution's payment"],
      ["own+pay+jam", "an own effect beside it"],
    ] as const)
      test(`a branch got ${whose} and failed: the join's side path refunds nothing`, async ({
        app,
      }) => {
        await paidBefore(app);
        const ended = await run(app, JamBranchStart, { first: word, then: "ok" });

        expect(timesSent("refund")).toBe(0);
        const isMixed = word !== "pay+jam";
        expect(ended).toBe(isMixed ? "paused" : "finished");
        expect(await heldEffects(app)).toHaveLength(isMixed ? 1 : 0);
      });

    test("a branch made the payment itself and failed: the join's side path refunds it once", async ({
      app,
    }) => {
      expect(await run(app, JamBranchStart, { first: "pay+jam", then: "ok" })).toBe("finished");
      expect(timesSent("refund")).toBe(1);
    });

    for (const word of ["pay", "write"]) {
      test(`a branch got the payment of a step before it (${word}), the join fails: its undo is skipped and names that step, whose own refund runs`, async ({
        app,
      }) => {
        expect(await run(app, BranchStart, { first: word, second: word })).toBe("finished");

        expect(timesSent("refund")).toBe(1);
        expect(await heldEffects(app)).toEqual([]);
        expect(await undosOf(app)).toMatchObject([
          {
            status: CompensationStatus.Skipped,
            compensated: { nodeId: "pay-second-action" },
            skipped: {
              otherSteps: [{ name: "charge", step: "pay-first-action", visitNumber: 1 }],
            },
          },
          {
            status: CompensationStatus.Compensated,
            compensated: { nodeId: "pay-first-action" },
          },
        ]);
      });

      test(`the same, and all fails before the refund (${word}): refunded once, by the step that paid`, async ({
        app,
      }) => {
        await run(app, BranchStart, { first: word, second: word, then: "all fails" });

        expect(timesSent("refund")).toBe(1);
        expect(await heldEffects(app)).toEqual([]);
        expect(await undosOf(app)).toContainEqual(
          expect.objectContaining({
            status: CompensationStatus.Compensated,
            compensated: expect.objectContaining({ nodeId: "pay-first-action" }) as unknown,
          }),
        );
      });

      for (const then of ["ok", "all fails"])
        test(`a branch got the payment a step before it made for good (${word}), the join fails, then ${then}: skipped, the order stays paid`, async ({
          app,
        }) => {
          const ended = await run(app, SettledStart, { first: word, second: word, then });

          if (then === "ok") expect(ended).toBe("finished");
          expect([timesSent("charge"), timesSent("refund")]).toEqual([1, 0]);
          expect(await heldEffects(app)).toEqual([]);
          expect(await undosOf(app)).toMatchObject([
            {
              status: CompensationStatus.Skipped,
              compensated: { nodeId: "pay-second-action" },
              skipped: {
                otherSteps: [{ name: "charge", step: "owner-settled-action", visitNumber: 1 }],
              },
            },
          ]);
        });

      test(`the paying step is undone, a later one that was given the payment stands (${word}): no undo, held, both named`, async ({
        app,
      }) => {
        await run(app, StandingStart, { first: word, second: word });

        expect(timesSent("refund")).toBe(0);
        expect(await heldEffects(app)).toMatchObject([
          {
            reason: HoldReason.EffectOutcomeUnknown,
            unknownEffects: [
              {
                name: "pay-first-action",
                mixed: {
                  own: ["charge"],
                  reliedOn: [
                    {
                      name: "charge",
                      executionIds: [],
                      visits: [{ nodeId: "owner-receipt-action", visitNumber: 1 }],
                    },
                  ],
                },
              },
            ],
          },
        ]);

        await app.liftHold({ threadId: "t-a" });
        expect(timesSent("refund") + timesSent("void")).toBe(0);
        expect(await heldEffects(app)).toEqual([]);
      });
    }

    for (const word of ["pay", "write"])
      test(`a quorum leaves out the branch that paid, the counted one got its payment (${word}): no refund, a person is asked`, async ({
        app,
      }) => {
        await run(app, WinnerStart, { first: word, second: `waitPaid+${word}`, then: "ok" });

        expect([timesSent("charge:"), timesSent("refund")]).toEqual([1, 0]);
        const visits = [{ nodeId: "owner-winner-action", visitNumber: 1 }];
        expect(await heldEffects(app)).toMatchObject([
          {
            reason: HoldReason.EffectOutcomeUnknown,
            unknownEffects: [
              {
                name: "owner-excluded-action",
                mixed: { own: ["charge"], reliedOn: [{ name: "charge", visits }] },
              },
            ],
          },
        ]);
      });

    for (const [where, start, then] of [
      ["the whole execution fails", PlainStart, "all fails"],
      ["a join fails", PlainJoinStart, "ok"],
      ["a join fails, then the whole execution", PlainJoinStart, "all fails"],
      ["both in a child that finished, the parent's join fails", PlainParentStart, "ok"],
      ["the same, then the whole parent", PlainParentStart, "all fails"],
    ] as const)
      for (const word of ["pay", "write"]) {
        test(`a step without an undo paid (${word}), a later one with an undo got its payment, ${where}: it stays paid, skipped, the payer named`, async ({
          app,
        }) => {
          await run(app, start, { first: word, second: word, then });

          expect([timesSent("charge:"), timesSent("refund")]).toEqual([1, 0]);
          expect(await heldEffects(app)).toEqual([]);
          const [kept, ...more] = await undosOf(app);
          expect(more).toEqual([]);
          expect(kept).toMatchObject({
            status: CompensationStatus.Skipped,
            compensated: { nodeId: "pay-second-action" },
          });
          const payer = { name: "charge", step: "owner-plain-action", visitNumber: 1 };
          expect(kept?.skipped?.otherSteps).toEqual([payer]);
        });

        test(`the same, but the step that paid failed after it (${word}), ${where}: the later one owns the payment, refunded once`, async ({
          app,
        }) => {
          await run(app, start, { first: `${word}+jam`, second: word, then });

          expect([timesSent("charge:"), timesSent("refund")]).toEqual([1, 1]);
          expect(await heldEffects(app)).toEqual([]);
        });
      }

    test("two steps with different undo actions, both on the side path: only the one of the step that paid runs", async ({
      app,
    }) => {
      expect(await run(app, OrderedStart)).toBe("finished");

      expect([timesSent("void"), timesSent("refund")]).toEqual([0, 1]);
      expect(await heldEffects(app)).toEqual([]);
    });

    test("the join undoes the paying branch and the one that was given its payment: one refund, nobody is asked", async ({
      app,
    }) => {
      expect(await run(app, BesideStart, { second: "waitPaid+pay" })).toBe("finished");

      expect(timesSent("refund")).toBe(1);
      expect(await heldEffects(app)).toEqual([]);
    });
  });
}
