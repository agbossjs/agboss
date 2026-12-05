/**
 * #864, #1467: one case of a run as a baseline keeps it — the verdict in words, the spend of the candidate alone, the
 * digits a diff can hold, and only what the run had.
 */
import { describe, expect, it } from "vitest";
import { CheckStatus, EvalStopReason, EvalTier, type EvalCaseReport } from "@agboss/core/eval";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { anchorOf, baselineTextOf, compactCaseOf } from "../../src/eval/baseline-compact.js";
import { baselineOf, caseOf as compact, sectionOf } from "./baseline-fixtures.js";

const result = (spend: number, checks: readonly (readonly [string, CheckStatus])[] = []) => ({
  executionUsd: spend,
  judgeUsd: 100,
  totalUsd: spend + 100,
  checks: checks.map(([check, status]) => ({ check, status })),
});

const reported = (over: Record<string, unknown> = {}): EvalCaseReport =>
  asFixture<EvalCaseReport>({
    name: "a",
    caseHash: "h",
    planned: 2,
    executed: 2,
    passed: 2,
    failed: 0,
    skipped: 0,
    passAtK: true,
    passHatK: true,
    isUnstable: false,
    runResults: [],
    ...over,
  });

const P = CheckStatus.Passed;
const F = CheckStatus.Failed;

describe("the verdict of a case in words", () => {
  it("counts what passed over what ran when there are no checks to name", () => {
    expect(compactCaseOf(reported()).verdictSummary).toBe("2/2 passed");
  });

  it("says how many of the planned runs ran when some were skipped", () => {
    expect(compactCaseOf(reported({ planned: 3, executed: 2, skipped: 1 })).verdictSummary).toBe(
      "2/2 of 3 passed",
    );
  });

  it("names each check once with the runs that passed it, in the order they first appear", () => {
    const found = reported({
      passed: 1,
      runResults: [
        result(0, [
          ["tools", P],
          ["answer", P],
        ]),
        result(0, [
          ["tools", P],
          ["answer", F],
        ]),
      ],
    });

    expect(compactCaseOf(found).verdictSummary).toBe(
      "1/2 passed (tools: 2/2 passed, answer: 1/2 passed)",
    );
  });

  it("counts a run for a check only when that very check passed in it", () => {
    const found = reported({
      passed: 0,
      runResults: [
        result(0, [
          ["a", F],
          ["b", P],
        ]),
        result(0, [["a", P]]),
      ],
    });

    expect(compactCaseOf(found).verdictSummary).toBe("0/2 passed (a: 1/2 passed, b: 1/2 passed)");
  });
});

describe("what a case keeps of a run", () => {
  it("averages the candidate's spend over the runs, to six digits, a judge's calls left out", () => {
    const found = reported({
      runResults: [result(0.1), result(0.2), result(0.3), result(0.0000028)],
    });

    expect(compactCaseOf(found).avgSpendUsd).toBe(0.150001);
    expect(compactCaseOf(reported()).avgSpendUsd).toBe(0);
  });

  it("is the case's own figures, a core case in every cohort unless it says otherwise", () => {
    const kept = compactCaseOf(reported({ flaky: undefined, isUnstable: true }));

    expect(kept).toMatchObject({
      caseId: "a",
      caseHash: "h",
      tier: EvalTier.Core,
      cohorts: ["*"],
      planned: 2,
      executed: 2,
      passed: 2,
      failed: 0,
      skipped: 0,
      passAtK: true,
      passHatK: true,
      flaky: true,
    });
    expect(compactCaseOf(reported({ tier: EvalTier.Full, cohorts: ["x", "y"] }))).toMatchObject({
      tier: EvalTier.Full,
      cohorts: ["x", "y"],
    });
  });

  it("marks an invariant, a stop reason and metrics only when the run had them", () => {
    const bare = compactCaseOf(reported({ isInvariant: false }));
    const full = compactCaseOf(
      reported({
        isInvariant: true,
        stopReason: EvalStopReason.BudgetExceeded,
        metrics: { usd: 1.23456789, tokens: 100.6, latencyMs: 20.5, retryRate: 0.123456 },
      }),
    );

    for (const key of ["isInvariant", "stopReason", "metrics", "nodes", "branches"])
      expect(bare).not.toHaveProperty(key);
    expect(full.isInvariant).toBe(true);
    expect(full.stopReason).toBe(EvalStopReason.BudgetExceeded);
    expect(full.metrics).toEqual({ usd: 1.234568, tokens: 101, latencyMs: 21, retryRate: 0.1235 });
  });

  it("keeps no latency for a case that had none", () => {
    const found = reported({ metrics: { usd: 1, tokens: 1, retryRate: 0 } });

    expect(compactCaseOf(found).metrics).toStrictEqual({ usd: 1, tokens: 1, retryRate: 0 });
  });
});

describe("the anchor and the text of a baseline", () => {
  it("anchors the cases that have metrics, by id", () => {
    const withMetrics = compact("a");
    const without = compact("b", { metrics: undefined });

    expect(anchorOf([withMetrics, without])).toStrictEqual({ a: withMetrics.metrics });
    expect(Object.keys(anchorOf([without]))).toEqual([]);
  });

  it("is JSON indented by two with a final newline", () => {
    const baseline = baselineOf({ core: sectionOf([]) });

    expect(baselineTextOf(baseline)).toBe(`${JSON.stringify(baseline, null, 2)}\n`);
    expect(baselineTextOf(baseline).startsWith('{\n  "kind"')).toBe(true);
  });
});
