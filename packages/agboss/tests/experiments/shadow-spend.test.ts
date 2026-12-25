/**
 * #1665 (Q7): what a shadow run spends is metered in its variant's own ledger scope, under `CostCategory.ShadowExperiment`, and is
 * never charged to — nor stopped by — a budget of the application, the tenant or the execution.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { refuseSeam } from "../../src/app/dry-run-registry.js";
import { counterOf, type ExecutionBudgetRecord } from "../../src/budgets/budget-check.js";
import { BudgetPeriod, BudgetScope } from "../../src/budgets/budget.js";
import { LimitError } from "../../src/core/error-families/limit-errors.js";
import {
  asShadowSpend,
  currentShadowRun,
  inShadowRun,
  notComparedAs,
  outcomeOf,
  shadowScopeOf,
  type ShadowRun,
} from "../../src/experiments/shadow-run.js";
import { CostCategory } from "../../src/finops/cost-category.js";
import { listenToUsage, tellUsage } from "../../src/finops/usage-listener.js";
import { ExecutionContext } from "../../src/index.js";
import type { CostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { SHADOW_BUDGET } from "../../src/run/open-budgets.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import { usd } from "../../src/units/index.js";
import {
  BriefStart,
  DraftDto,
  DrafterAgent,
  maxSpendReads,
  ReviewerAgent,
  ShopApplication,
  shopLedgers,
} from "../budgets/fixtures/budgets.application.js";
import { liveExecutionContextOf } from "../../src/flow/context/live-context.js";
import { usageRecord } from "../helpers.js";
import { execute } from "../helpers/flow.js";
import { inStep } from "../helpers/in-step.js";

const RUN: ShadowRun = { experimentId: "exp-1", variantId: "terse", maxSpendUsd: 0.05 };
const acme = { tenantId: "acme", dailyBudgetUsd: 0.03 };
const shop = testWith(ShopApplication, { storage: "listed" });

const ledgerNow = (): CostLedgerRepository => {
  const ledger = shopLedgers.at(-1);
  if (ledger === undefined) throw new Error("the application has not started");
  return ledger;
};

const spentIn = async (record: ExecutionBudgetRecord, now: Date): Promise<number> =>
  (await ledgerNow().findUsageByCounter(counterOf(record, now))).spent;

const production = (name: string, scope: BudgetScope, key: string): ExecutionBudgetRecord => ({
  budget: { name },
  scope,
  period: BudgetPeriod.Day,
  key,
});

const shadowScope = (run: ShadowRun): ExecutionBudgetRecord => ({
  budget: { name: SHADOW_BUDGET },
  scope: BudgetScope.Execution,
  key: shadowScopeOf(run),
});

beforeEach(() => {
  maxSpendReads.length = 0;
});

describe("the shadow run the code is in", () => {
  it("is there inside it only, across awaits", async () => {
    expect(currentShadowRun()).toBeUndefined();
    await inShadowRun(RUN, async () => {
      await Promise.resolve();
      expect(currentShadowRun()).toBe(RUN);
    });
    expect(currentShadowRun()).toBeUndefined();
  });

  it("is what executionContext.isShadowExperiment says", async () => {
    const context = liveExecutionContextOf(ExecutionContext);

    expect(await inStep(() => context.isShadowExperiment)).toBe(false);
    expect(await inShadowRun(RUN, () => inStep(() => context.isShadowExperiment))).toBe(true);
  });

  it("names its spend once, and leaves any other spend alone", () => {
    const spend = usageRecord("drafter-agent", 1);

    expect(asShadowSpend(spend)).toBe(spend);
    const marked = inShadowRun(RUN, () => asShadowSpend(spend));
    expect(marked).toEqual({ ...spend, caller: "shadow-experiment:drafter-agent" });
    expect(inShadowRun(RUN, () => asShadowSpend(marked))).toBe(marked);
  });

  it("is told to the metrics as shadow spend", () => {
    const told: string[] = [];
    listenToUsage((record) => told.push(record.caller));
    try {
      tellUsage(usageRecord("drafter-agent", 1));
      inShadowRun(RUN, () => tellUsage(usageRecord("drafter-agent", 1)));
    } finally {
      listenToUsage(undefined);
    }

    expect(told).toEqual(["drafter-agent", "shadow-experiment:drafter-agent"]);
  });
});

describe("whether a shadow run is compared with control (#1665 r2 N1)", () => {
  it("is decided once: by the first thing that kept it from being one, else by its end", () => {
    const [shed, ended] = [{ ...RUN }, { ...RUN }];
    notComparedAs(shed, "rate_limit");
    notComparedAs(shed, "stopped");
    expect(outcomeOf(shed)).toBe("rate_limit");

    expect(outcomeOf(ended)).toBeUndefined();
    notComparedAs(ended, "stopped");
    expect(outcomeOf(ended)).toBeUndefined();
  });

  it("a run whose hold was over before it ended is none", () => {
    const hold = new AbortController();
    const run = { ...RUN, signal: hold.signal };
    hold.abort();
    expect(outcomeOf(run)).toBe("stopped");
  });

  it("a run the dry run refused something is none, whatever its flow made of the error", () => {
    const run = { ...RUN };
    expect(() => inShadowRun(run, () => refuseSeam("rag.write"))).toThrow(/refused/);
    expect(outcomeOf(run)).toBe("refused");
    expect(() => refuseSeam("rag.write")).toThrow(/refused/);
  });
});

describe("the budgets of a shadow run", () => {
  shop(
    "its spend is the variant's alone, over its shadows, until maxSpendUsd stops the next one",
    async ({ app, mockModel, clock }) => {
      mockModel(DrafterAgent).thenReturnAlways(
        replyWith(DraftDto, { text: "a draft" }, { cost: usd(0.02) }),
      );
      mockModel(ReviewerAgent).thenReturnAlways(replyWith("fine", { cost: usd(0.02) }));
      const shadow = () =>
        inShadowRun(RUN, () =>
          execute(app, BriefStart, { text: "a brief" }, { tenant: acme, dryRun: true }),
        );

      // $0.04 is over the tenant's $0.03 a day: no production budget sees it
      const result = await shadow();

      expect(result.spend.byCategory[CostCategory.ShadowExperiment]).toBeCloseTo(0.04);
      expect(result.spend.byCategory[CostCategory.Agents]).toBe(0);
      expect(maxSpendReads).toEqual([]);
      const now = clock.now();
      expect(await spentIn(shadowScope(RUN), now)).toBeCloseTo(0.04);
      for (const [name, scope, key] of [
        ["shop-application-daily-budget", BudgetScope.Application, "shop-application"],
        ["shop-tenant-daily-budget", BudgetScope.Tenant, "acme"],
      ] as const)
        expect(await spentIn(production(name, scope, key), now)).toBe(0);

      // the second shadow of the variant goes over $0.05 in its first call; another variant's scope is its own
      await expect(shadow()).rejects.toMatchObject({
        code: "limit.budget",
        budget: { name: SHADOW_BUDGET },
        key: "shadow-experiment:exp-1:terse",
      });
      expect(await spentIn(shadowScope({ ...RUN, variantId: "other" }), now)).toBe(0);
      await expect(shadow()).rejects.toBeInstanceOf(LimitError.Budget);

      // and live traffic is not stopped by what the shadows spent
      mockModel(DrafterAgent).thenReturnAlways(
        replyWith(DraftDto, { text: "a draft" }, { cost: usd(0.01) }),
      );
      mockModel(ReviewerAgent).thenReturnAlways(replyWith("fine", { cost: usd(0.01) }));
      const live = await execute(app, BriefStart, { text: "a brief" }, { tenant: acme });
      expect(live.spend.byCategory[CostCategory.ShadowExperiment]).toBe(0);
      expect(
        await spentIn(production("shop-tenant-daily-budget", BudgetScope.Tenant, "acme"), now),
      ).toBeCloseTo(0.02);
    },
  );

  shop(
    "a variant with no maxSpendUsd is metered and never stopped",
    async ({ app, mockModel, clock }) => {
      mockModel(DrafterAgent).thenReturnAlways(
        replyWith(DraftDto, { text: "a draft" }, { cost: usd(3) }),
      );
      mockModel(ReviewerAgent).thenReturnAlways(replyWith("fine", { cost: usd(3) }));
      const run = { experimentId: "exp-2", variantId: "free" };

      await inShadowRun(run, () =>
        execute(app, BriefStart, { text: "a brief" }, { tenant: acme, dryRun: true }),
      );

      expect(await spentIn(shadowScope(run), clock.now())).toBeCloseTo(6);
    },
  );
});
