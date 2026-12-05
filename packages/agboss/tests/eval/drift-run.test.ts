/** #866 — a run's comparison, and each of its failed cases, told by the same classifier. */
import { describe, expect, it } from "vitest";
import {
  driftOfCase,
  driftOfComparison,
  DriftClassification,
  type DriftContext,
} from "../../src/eval/drift/index.js";
import { CaseComparison, type EvalCaseComparison } from "../../src/eval/run/comparison.js";

const passes = (passed: number, executed: number) => ({ passed, executed, planned: executed });
const one = (
  name: string,
  comparison: CaseComparison,
  baseline?: ReturnType<typeof passes>,
  candidate?: ReturnType<typeof passes>,
): EvalCaseComparison => ({
  name,
  comparison,
  ...(baseline === undefined ? {} : { baseline }),
  ...(candidate === undefined ? {} : { candidate }),
});
const context: DriftContext = {
  manifestChanged: false,
  unpinnedDependencies: [],
  correlatedProviders: [],
};

describe("driftOfCase", () => {
  it("a regressed case is classified by its own passes", () => {
    const found = driftOfCase(
      one("a", CaseComparison.Regressed, passes(10, 10), passes(0, 10)),
      context,
    );
    expect(found?.kind).toBe(DriftClassification.SuspectedProviderDrift);
    expect(found?.sampleCount).toEqual({ baseline: 10, candidate: 10 });
  });

  it("a case that did not regress against a baseline is told nothing: a failure alone infers nothing", () => {
    for (const verdict of [
      CaseComparison.Unchanged,
      CaseComparison.Improved,
      CaseComparison.FlakyOnBaseline,
      CaseComparison.New,
      CaseComparison.Removed,
      CaseComparison.Changed,
    ])
      expect(
        driftOfCase(one("a", verdict, passes(10, 10), passes(0, 10)), context),
      ).toBeUndefined();
  });

  it("a regressed case with no passes on a side is told nothing", () => {
    expect(driftOfCase(one("a", CaseComparison.Regressed, passes(1, 1)), context)).toBeUndefined();
    expect(
      driftOfCase(one("a", CaseComparison.Regressed, undefined, passes(0, 1)), context),
    ).toBeUndefined();
  });
});

describe("driftOfComparison", () => {
  const cases = [
    one("a", CaseComparison.Regressed, passes(5, 5), passes(0, 5)),
    one("b", CaseComparison.Unchanged, passes(5, 5), passes(5, 5)),
    one("changed", CaseComparison.Changed, passes(0, 100), passes(100, 100)),
    one("new", CaseComparison.New, undefined, passes(50, 50)),
    one("gone", CaseComparison.Removed, passes(50, 50)),
  ];

  it("sums the passes of the cases both runs have, and leaves out a changed, a new and a removed case", () => {
    const found = driftOfComparison({ cases, regressed: ["a"] }, context);
    expect(found?.sampleCount).toEqual({ baseline: 10, candidate: 10 });
    // 10/10 against 5/10: the bounds are Wilson's, and they overlap — a drop of half of one case in two is not yet beyond the variance
    expect(found?.intervals.baseline.lower).toBeCloseTo(10 / (10 + 1.96 * 1.96), 10);
    expect(found?.intervals.candidate.upper).toBeCloseTo(0.7634, 3);
    expect(found?.reason).toBe("intervals-overlap");
  });

  it("a run in which nothing regressed is told nothing", () => {
    expect(driftOfComparison({ cases, regressed: [] }, context)).toBeUndefined();
  });

  it("the context rides along: the manifest, the minimum, the alternatives and the correlation", () => {
    const alias = { kind: "model-alias", name: "m", detail: "d" } as const;
    const found = driftOfComparison(
      { cases, regressed: ["a"] },
      {
        manifestChanged: true,
        unpinnedDependencies: [alias],
        correlatedProviders: [{ provider: "p", model: "m", suites: ["x", "y"] }],
      },
    );
    expect(found?.kind).toBe(DriftClassification.RegressionDetected);
    expect(found?.unpinnedDependencies).toEqual([alias]);
    expect(found?.correlatedProviders).toHaveLength(1);
    expect(
      driftOfComparison({ cases, regressed: ["a"] }, { ...context, minSampleCount: 11 })?.reason,
    ).toBe("insufficient-samples");
  });
});
