/**
 * #864: the slices and the Pareto budgets of a run against its baseline, over the cases both have.
 */
import { describe, expect, it } from "vitest";
import { compareEvalRuns } from "../../src/eval/run/compare-runs.js";
import { EvalParetoMetric } from "../../src/eval/run/compare-gates.js";
import type { EvalCaseReport, EvalRunReport } from "../../src/eval/run/report.js";
import type { EvalCaseMetrics } from "../../src/eval/run/case-metrics.js";
import type { EvalRunPolicy } from "../../src/eval/suite/policy.js";

const caseOf = (
  name: string,
  over: Partial<EvalCaseReport> & { readonly hash?: string } = {},
): EvalCaseReport => {
  const { hash, ...rest } = over;
  return {
    name,
    caseHash: hash ?? name,
    planned: 2,
    executed: 2,
    passed: 2,
    failed: 0,
    skipped: 0,
    passAtK: true,
    passHatK: true,
    isUnstable: false,
    runResults: [],
    cohorts: ["*"],
    ...rest,
  };
};

const failing = (name: string, cohorts: readonly string[] = ["*"]): EvalCaseReport =>
  caseOf(name, { passed: 0, failed: 2, passAtK: false, passHatK: false, cohorts });

const runOf = (cases: readonly EvalCaseReport[], policy?: Partial<EvalRunPolicy>): EvalRunReport =>
  ({
    suite: "s",
    configHash: "c",
    startedAt: new Date(0),
    runs: 2,
    cases,
    policy: policy && {
      sliceTolerance: 0,
      ratchetNoiseFloor: { cost: 0.03, tokens: 0.03, latency: 0.15 },
      ...policy,
    },
  }) as EvalRunReport;

const metrics = (over: Partial<EvalCaseMetrics> = {}): EvalCaseMetrics => ({
  usd: 1,
  tokens: 100,
  latencyMs: 1000,
  retryRate: 0,
  ...over,
});

describe("#864: slices", () => {
  it("a cohort whose pass rate fell past the tolerance regressed; the suite's * is a cohort", () => {
    const base = runOf([
      caseOf("a", { cohorts: ["*", "region:eu"] }),
      caseOf("b", { cohorts: ["*", "region:us"] }),
    ]);
    const now = runOf([
      failing("a", ["*", "region:eu"]),
      caseOf("b", { cohorts: ["*", "region:us"] }),
    ]);

    const { slices } = compareEvalRuns(base, now, "f");

    expect(
      slices?.map((one) => [one.cohort, one.baselineRate, one.candidateRate, one.isRegressed]),
    ).toEqual([
      ["*", 1, 0.5, true],
      ["region:eu", 1, 0, true],
      ["region:us", 1, 1, false],
    ]);
  });

  it("a fall within the suite's sliceTolerance is not a regression; the invariant cohort has none", () => {
    const cases = (second: EvalCaseReport) => [
      caseOf("a", { cohorts: ["*", "invariant:true"] }),
      second,
      caseOf("c"),
      caseOf("d"),
    ];
    const base = runOf(cases(caseOf("b")));
    const now = runOf(cases(failing("b")), { sliceTolerance: 0.3 });
    const invariantNow = runOf(
      [failing("a", ["*", "invariant:true"]), caseOf("b"), caseOf("c"), caseOf("d")],
      { sliceTolerance: 0.5 },
    );

    expect(compareEvalRuns(base, now, "f").slices?.find((one) => one.cohort === "*")).toMatchObject(
      {
        candidateRate: 0.75,
        tolerance: 0.3,
        isRegressed: false,
      },
    );
    expect(
      compareEvalRuns(base, invariantNow, "f").slices?.find(
        (one) => one.cohort === "invariant:true",
      ),
    ).toMatchObject({ tolerance: 0, isRegressed: true });
  });

  it("only the cases both have, unchanged, count: a new, removed or changed case says nothing", () => {
    const base = runOf([caseOf("a"), caseOf("gone"), caseOf("moved", { hash: "1" })]);
    const now = runOf([caseOf("a"), failing("new"), { ...failing("moved"), caseHash: "2" }]);

    const { slices } = compareEvalRuns(base, now, "f");

    expect(slices).toEqual([
      {
        cohort: "*",
        cases: 1,
        baselineRate: 1,
        candidateRate: 1,
        tolerance: 0,
        isRegressed: false,
      },
    ]);
  });

  it("an unknown pass^k is neither a pass nor a failure: the case leaves the rate", () => {
    const base = runOf([caseOf("a"), caseOf("b")]);
    const now = runOf([caseOf("a"), caseOf("b", { passHatK: "unknown", passAtK: "unknown" })]);

    expect(compareEvalRuns(base, now, "f").slices?.[0]).toMatchObject({
      cases: 1,
      candidateRate: 1,
    });
  });
});

describe("#864: Pareto budgets", () => {
  const withMetrics = (over: Partial<EvalCaseMetrics>, name = "a") =>
    caseOf(name, { metrics: metrics(over) });

  it("a run that costs, takes or spends more than its budget allows over the baseline is over it", () => {
    const base = runOf([withMetrics({})]);
    const now = runOf([withMetrics({ usd: 1.5, tokens: 130, latencyMs: 2500 })], {
      pareto: { maxCostDelta: 0.2, maxTokenDelta: 0.5, maxLatencyDelta: 1 },
    });

    expect(compareEvalRuns(base, now, "f").pareto).toEqual([
      { metric: EvalParetoMetric.Cost, baseline: 1, candidate: 1.5, limit: 0.2 },
      { metric: EvalParetoMetric.Latency, baseline: 1000, candidate: 2500, limit: 1 },
    ]);
  });

  describe("the cost, tokens and latency are the mean of one executed run (decision 137)", () => {
    const ran = (executed: number, over: Partial<EvalCaseMetrics>, name = "a") =>
      caseOf(name, { planned: executed, executed, metrics: metrics(over) });
    const budget = { pareto: { maxCostDelta: 0.1, maxTokenDelta: 0.1, maxLatencyDelta: 0.1 } };

    it("a stability run (k = 3) of the same code is no regression against a fast-gate baseline (k = 1)", () => {
      const base = runOf([ran(1, {}), ran(1, { usd: 4, tokens: 400 }, "b")]);
      const now = runOf([ran(3, {}), ran(3, { usd: 4, tokens: 400 }, "b")], budget);

      expect(compareEvalRuns(base, now, "f").pareto).toEqual([]);
      expect(compareEvalRuns(now, base, "f").pareto).toEqual([]);
    });

    it("a real increase of the cost of one run is a regression whatever k each side ran", () => {
      const base = runOf([ran(1, {})]);
      const now = runOf([ran(3, { usd: 1.5, tokens: 200, latencyMs: 3000 })], budget);

      expect(compareEvalRuns(base, now, "f").pareto).toEqual([
        { metric: EvalParetoMetric.Cost, baseline: 1, candidate: 1.5, limit: 0.1 },
        { metric: EvalParetoMetric.Tokens, baseline: 100, candidate: 200, limit: 0.1 },
        { metric: EvalParetoMetric.Latency, baseline: 1000, candidate: 3000, limit: 0.1 },
      ]);
    });

    it("the mean weighs each case by the runs it executed", () => {
      const base = runOf([ran(1, { usd: 1 }), ran(3, { usd: 3 }, "b")]);
      const now = runOf([ran(1, { usd: 1 }), ran(3, { usd: 3 }, "b")], budget);

      expect(compareEvalRuns(base, now, "f").pareto).toEqual([]);
      const dearer = runOf([ran(1, { usd: 1 }), ran(3, { usd: 3.4 }, "b")], budget);
      expect(compareEvalRuns(base, dearer, "f").pareto).toEqual([
        { metric: EvalParetoMetric.Cost, baseline: 2.5, candidate: 2.8, limit: 0.1 },
      ]);
    });

    it("a case with no latency counts as 0 and nothing executed is a mean of 0, never a division by 0", () => {
      const base = runOf([caseOf("a", { metrics: { usd: 1, tokens: 1, retryRate: 0 } })]);
      const none = runOf([caseOf("a", { executed: 0, metrics: metrics({}) })], budget);

      expect(compareEvalRuns(base, none, "f").pareto).toEqual([]);
    });
  });

  it("a case executed on one side only moves no mean either way (the means are over the cases both executed)", () => {
    const budget = { pareto: { maxCostDelta: 0.1, maxTokenDelta: 0.1, maxRetryRate: 0.25 } };
    const ran = (name: string, over: Partial<EvalCaseMetrics>) =>
      caseOf(name, { metrics: metrics(over) });
    const skipped = (name: string) => caseOf(name, { executed: 0, metrics: metrics({}) });
    // the case "b" is dear and retried, but only one side executed it
    const dear = ran("b", { usd: 50, tokens: 5000, retryRate: 1 });

    const same = runOf([ran("a", {}), skipped("b")]);
    const sameWith = runOf([ran("a", {}), dear], budget);
    expect(compareEvalRuns(same, sameWith, "f").pareto).toEqual([]);

    const sameNow = runOf([ran("a", {}), skipped("b")], budget);
    const baseWith = runOf([ran("a", {}), dear]);
    expect(compareEvalRuns(baseWith, sameNow, "f").pareto).toEqual([]);

    // and a real increase of the case both executed is still seen
    const worse = runOf([ran("a", { usd: 2 }), skipped("b")], budget);
    expect(compareEvalRuns(baseWith, worse, "f").pareto?.map((one) => one.metric)).toEqual([
      EvalParetoMetric.Cost,
    ]);
  });

  it("within the budget, or with none declared, nothing is over", () => {
    const base = runOf([withMetrics({})]);
    const within = runOf([withMetrics({ usd: 1.1 })], {
      pareto: { maxCostDelta: 0.2, maxTokenDelta: 0.2 },
    });
    const none = runOf([withMetrics({ usd: 9 })], {});

    expect(compareEvalRuns(base, within, "f").pareto).toEqual([]);
    expect(compareEvalRuns(base, none, "f").pareto).toEqual([]);
  });

  it("a baseline of $0 has no share to be over; the tokens' twin still gates", () => {
    const base = runOf([withMetrics({ usd: 0 })]);
    const now = runOf([withMetrics({ usd: 5, tokens: 500 })], {
      pareto: { maxCostDelta: 0.1, maxTokenDelta: 0.1 },
    });

    expect(compareEvalRuns(base, now, "f").pareto?.map((one) => one.metric)).toEqual([
      EvalParetoMetric.Tokens,
    ]);
  });

  it("the retry rate is an absolute cap over the runs, weighted by the runs each case executed", () => {
    const base = runOf([withMetrics({})]);
    const now = runOf([withMetrics({ retryRate: 0.5 }, "a")], { pareto: { maxRetryRate: 0.25 } });

    expect(compareEvalRuns(base, now, "f").pareto).toEqual([
      { metric: EvalParetoMetric.RetryRate, candidate: 0.5, limit: 0.25 },
    ]);
  });

  it("only the cases both have count: a new expensive case is not a budget breach", () => {
    const base = runOf([withMetrics({})]);
    const now = runOf([withMetrics({}), withMetrics({ usd: 100 }, "new")], {
      pareto: { maxCostDelta: 0.1, maxTokenDelta: 0.1 },
    });

    expect(compareEvalRuns(base, now, "f").pareto).toEqual([]);
  });
});
