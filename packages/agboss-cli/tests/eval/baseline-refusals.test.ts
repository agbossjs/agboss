/** #1467 / #864 — why a run is no baseline: the words and the codes a person or a CI reads. */
import { EvalBudgetLimit, EvalStopReason, type EvalRunReport } from "@agboss/core/eval";
import { describe, expect, it } from "vitest";
import { EXIT_CODES } from "../../src/cli/errors.js";
import { budgetFailure, isCutShort, saveFailureOf } from "../../src/eval/baseline-refusals.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const report = (over: {
  readonly cases?: readonly { name: string; passHatK?: boolean; stopReason?: EvalStopReason }[];
  readonly budget?: Record<string, unknown>;
}): EvalRunReport =>
  asFixture<EvalRunReport>({
    cases: over.cases ?? [],
    budget: over.budget,
    summary: { executedRuns: 3, plannedRuns: 10, skippedRuns: 7 },
  });

const cut = { name: "a", stopReason: EvalStopReason.BudgetExceeded };

describe("isCutShort", () => {
  it("is true when any case was stopped by a limit, false when none was", () => {
    expect(isCutShort(report({ cases: [{ name: "a" }, cut] }))).toBe(true);
    expect(isCutShort(report({ cases: [{ name: "a" }, { name: "b" }] }))).toBe(false);
    expect(isCutShort(report({ cases: [] }))).toBe(false);
  });
});

describe("budgetFailure", () => {
  it("names the token limit and what was spent of it", () => {
    const error = budgetFailure(
      report({
        budget: { exceeded: EvalBudgetLimit.Tokens, maxTokens: 500, spentTokens: 612 },
      }),
      false,
    );

    expect(error.code).toBe("eval.budget-exceeded");
    expect(EXIT_CODES[error.kind]).toBe(8);
    expect(error.message).toBe(
      "--max-tokens 500 (612 spent) was reached: 3 of 10 runs ran, 7 were skipped",
    );
  });

  it("names the spend limit with four decimals of what was spent, and says no baseline was saved when saving", () => {
    const budget = { exceeded: EvalBudgetLimit.Spend, maxSpendUsd: 0.5, spentUsd: 0.51234 };

    expect(budgetFailure(report({ budget }), true).message).toBe(
      "--max-spend $0.5 ($0.5123 spent) was reached: 3 of 10 runs ran, 7 were skipped: no baseline was saved",
    );
  });

  it("does not throw on a report that kept no budget: the limit is then unknown, never a crash", () => {
    expect(budgetFailure(report({}), false).message).toBe(
      "--max-spend $undefined ($0.0000 spent) was reached: 3 of 10 runs ran, 7 were skipped",
    );
  });
});

describe("saveFailureOf", () => {
  it("is a budget failure that says nothing was saved when a limit cut the run short", () => {
    const error = saveFailureOf(
      report({ cases: [cut], budget: { exceeded: EvalBudgetLimit.Spend, spentUsd: 1 } }),
    );

    expect(error?.code).toBe("eval.budget-exceeded");
    expect(error?.message).toContain(": no baseline was saved");
  });

  it("names every case that did not pass every run, with the right plural", () => {
    const one = saveFailureOf(report({ cases: [{ name: "a", passHatK: true }, { name: "b" }] }));
    const two = saveFailureOf(report({ cases: [{ name: "a" }, { name: "b", passHatK: false }] }));

    expect([one?.code, EXIT_CODES[one?.kind ?? "internal"]]).toEqual(["eval.baseline-broken", 5]);
    expect(one?.message).toBe("no baseline was saved: 1 case did not pass every run — b");
    expect(two?.message).toBe("no baseline was saved: 2 cases did not pass every run — a, b");
  });

  it("is none for a run whose every case passed every run", () => {
    expect(saveFailureOf(report({ cases: [{ name: "a", passHatK: true }] }))).toBeUndefined();
  });
});
