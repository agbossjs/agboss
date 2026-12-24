/**
 * #267, #727: what reading a free-text reply cost is in the budgets' ledger once, however many passes the run makes
 * after it. A child in its parent's process keeps the reply's spend in its own thread, which the next pass of the tree
 * does not see at its start: the spend is told from new spend by its ledger id alone.
 */
import { describe, expect } from "vitest";
import { BudgetScope } from "../../src/budgets/budget.js";
import type { Class } from "../../src/components/injection.js";
import { CostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { usd } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import {
  PricedFirstDto,
  PricedFirstInterpreter,
  PricedGrandparentStart,
  PricedParentStart,
  PricedQuestionsStart,
  PricedRepliesApplication,
  PricedSecondDto,
  PricedSecondInterpreter,
} from "./fixtures/priced-replies.fixture.js";

const test = testWith(PricedRepliesApplication);
const [FIRST, SECOND] = [0.02, 0.03];

/** The tenant's counter of the test's day. */
const spentToday = async (app: TestApp): Promise<number> =>
  (
    await app.resolve(CostLedgerRepository).findUsageByCounter({
      budget: "test-tenant-daily-budget",
      scope: BudgetScope.Tenant,
      key: "default",
      period: "2026-01-05",
    })
  ).spent;

const PLACES: readonly (readonly [string, Class])[] = [
  ["the root", PricedQuestionsStart],
  ["a child in its parent's process", PricedParentStart],
  ["a child of a child on any instance", PricedGrandparentStart],
];

describe("the spend of a reply is in the ledger once", () => {
  for (const [place, start] of PLACES)
    test(`${place} asks twice: after each reply the ledger holds what the replies cost`, async ({
      app,
      mockModel,
    }) => {
      mockModel(PricedFirstInterpreter).respondWith(() =>
        replyWith(PricedFirstDto, { first: true }, { cost: usd(FIRST) }),
      );
      mockModel(PricedSecondInterpreter).respondWith(() =>
        replyWith(PricedSecondDto, { second: true }, { cost: usd(SECOND) }),
      );
      const paused = await execute(app, start, { orderId: "o-1" });

      const again = await app.resume({ pauseId: paused.pending[0]?.pauseId ?? "", reply: "yes" });
      const afterFirst = await spentToday(app);
      const done = await app.resume({ pauseId: again.pending[0]?.pauseId ?? "", reply: "yes" });

      expect(afterFirst).toBeCloseTo(FIRST, 9);
      expect(await spentToday(app)).toBeCloseTo(FIRST + SECOND, 9);
      expect(done.spend.totalUsd).toBeCloseTo(FIRST + SECOND, 9);
    });
});
