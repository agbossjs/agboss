/** #866 — what a run says of a regression: the classifier's finding beside the table, never a changed exit code. */
import { describe, expect, it } from "vitest";
import {
  CaseComparison,
  DriftClassification,
  type EvalCaseReport,
  type EvalDriftAssessment,
  type EvalModelUse,
  type EvalRunReport,
} from "@agboss/core/eval";
import { ComponentKind } from "../../../agboss/src/flow/runtime/records.js";
import { comparisonLines } from "../../src/eval/baseline.js";
import {
  correlationsOf,
  driftContextOf,
  driftOfFailed,
  driftLines,
  regressedAmong,
  regressedSuitesOf,
  runIdentityChanged,
  withDrift,
} from "../../src/eval/drift-cli.js";
import { compareEvalRuns } from "../../../agboss/src/eval/run/compare-runs.js";

const use = (component: string, model: string, provider = "openai"): EvalModelUse => ({
  component,
  kind: ComponentKind.Agent,
  model,
  provider,
});

const caseOf = (name: string, passed: number, executed: number): EvalCaseReport => ({
  name,
  caseHash: `h-${name}`,
  planned: executed,
  executed,
  passed,
  failed: executed - passed,
  skipped: 0,
  passAtK: passed > 0,
  passHatK: passed === executed,
  isUnstable: passed > 0 && passed < executed,
  runResults: [],
});

const runOf = (
  more: Partial<EvalRunReport> & { cases: readonly EvalCaseReport[] },
): EvalRunReport =>
  ({ configHash: "c1", models: [use("agent", "gpt-4.1")], judges: [], ...more }) as EvalRunReport;

describe("runIdentityChanged", () => {
  const baseline = runOf({ cases: [] });
  it("is false for the same workflow hash, models and judges, in any order", () => {
    expect(runIdentityChanged(baseline, runOf({ cases: [] }))).toBe(false);
    const two = [use("a", "m1"), use("b", "m2")];
    expect(
      runIdentityChanged(
        runOf({ cases: [], models: two }),
        runOf({ cases: [], models: [...two].reverse() }),
      ),
    ).toBe(false);
  });
  it("is true when the hash, a model or a judge moved", () => {
    expect(runIdentityChanged(baseline, runOf({ cases: [], configHash: "c2" }))).toBe(true);
    expect(
      runIdentityChanged(baseline, runOf({ cases: [], models: [use("agent", "gpt-5")] })),
    ).toBe(true);
    expect(
      runIdentityChanged(
        baseline,
        runOf({ cases: [], models: [use("agent", "gpt-4.1", "azure")] }),
      ),
    ).toBe(true);
    expect(runIdentityChanged(baseline, runOf({ cases: [], judges: [use("j", "m")] }))).toBe(true);
  });
  it("is true when a model's explicit snapshot moved or appeared, and false when it is the same", () => {
    const snap = (modelSnapshot: string): EvalModelUse => ({
      ...use("agent", "gpt-4.1"),
      modelSnapshot,
    });
    const pinned = runOf({ cases: [], models: [snap("s-1")] });
    expect(runIdentityChanged(pinned, runOf({ cases: [], models: [snap("s-1")] }))).toBe(false);
    expect(runIdentityChanged(pinned, runOf({ cases: [], models: [snap("s-2")] }))).toBe(true);
    expect(runIdentityChanged(baseline, pinned)).toBe(true);
  });
  it("fails closed: what a baseline did not keep cannot be told, so it counts as changed", () => {
    expect(runIdentityChanged(runOf({ cases: [], models: undefined }), runOf({ cases: [] }))).toBe(
      true,
    );
    expect(runIdentityChanged(baseline, runOf({ cases: [], judges: undefined }))).toBe(true);
    expect(
      runIdentityChanged(
        runOf({ cases: [], models: undefined, judges: undefined }),
        runOf({ cases: [], models: undefined, judges: undefined }),
      ),
    ).toBe(false);
  });
});

describe("withDrift", () => {
  const baseline = runOf({ cases: [caseOf("a", 10, 10), caseOf("b", 10, 10)] });
  const ran = runOf({ cases: [caseOf("a", 0, 10), caseOf("b", 10, 10)] });
  const compared = compareEvalRuns(baseline, ran, "base.json");

  it("a regression with nothing changed is a SUSPECTED drift, listing the alias that may explain it", () => {
    const found = withDrift(compared, ran, baseline, []).drift;
    expect(compared.regressed).toEqual(["a"]);
    expect(found?.sampleCount).toEqual({ baseline: 20, candidate: 20 });
    // 20/20 against 10/20: Wilson's 95 % bounds part at these sample sizes
    expect(found?.kind).toBe(DriftClassification.SuspectedProviderDrift);
    expect(found?.unpinnedDependencies.map((one) => [one.kind, one.name])).toEqual([
      ["model-alias", "agent"],
    ]);
  });

  it("a model pinned by an explicit snapshot is not listed as an alias", () => {
    const pinnedRun = runOf({
      cases: ran.cases,
      models: [{ ...use("agent", "gpt-4.1"), modelSnapshot: "s-1" }],
    });
    const pinnedBase = runOf({
      cases: baseline.cases,
      models: [{ ...use("agent", "gpt-4.1"), modelSnapshot: "s-1" }],
    });
    const found = withDrift(
      compareEvalRuns(pinnedBase, pinnedRun, "b"),
      pinnedRun,
      pinnedBase,
      [],
    ).drift;
    expect(found?.unpinnedDependencies.map((one) => one.kind)).not.toContain("model-alias");
  });

  it("a changed model is a RegressionDetected: the provider is not blamed for a change the build made", () => {
    const moved = runOf({ cases: ran.cases, models: [use("agent", "gpt-5")] });
    expect(withDrift(compareEvalRuns(baseline, moved, "b"), moved, baseline, []).drift?.kind).toBe(
      DriftClassification.RegressionDetected,
    );
  });

  it("a run with no regression is returned as it was, with no drift", () => {
    const same = compareEvalRuns(baseline, baseline, "b");
    expect(withDrift(same, baseline, baseline, [])).toBe(same);
  });

  it("the suite's own minimum is read from its policy", () => {
    const strict = runOf({
      cases: ran.cases,
      policy: {
        sliceTolerance: 0,
        driftMinSamples: 21,
        ratchetNoiseFloor: { cost: 0, tokens: 0, latency: 0 },
      },
    });
    expect(
      withDrift(compareEvalRuns(baseline, strict, "b"), strict, baseline, []).drift?.reason,
    ).toBe("insufficient-samples");
  });

  it("the verdicts of the table stay: the regression is the same, the drift is a note beside it", () => {
    const found = withDrift(compared, ran, baseline, []);
    expect(found.regressed).toEqual(["a"]);
    expect(found.cases.find((one) => one.name === "a")?.comparison).toBe(CaseComparison.Regressed);
  });
});

describe("driftContextOf", () => {
  it("lists only what is unpinned: a dated model is not", () => {
    const ran = runOf({ cases: [], models: [use("a", "gpt-4.1-2025-04-14"), use("b", "fast")] });
    expect(driftContextOf(ran, true, []).unpinnedDependencies.map((one) => one.name)).toEqual([
      "b",
    ]);
    expect(driftContextOf(ran, true, []).manifestChanged).toBe(true);
    expect(driftContextOf(ran, false, []).manifestChanged).toBe(false);
  });
  it("carries no minimum unless the suite said one", () => {
    expect(driftContextOf(runOf({ cases: [] }), false, [])).not.toHaveProperty("minSampleCount");
  });
  it("a run that recorded no models lists none", () => {
    expect(
      driftContextOf(runOf({ cases: [], models: undefined }), false, []).unpinnedDependencies,
    ).toEqual([]);
  });
});

describe("--all: suites that regressed on one model together", () => {
  const baseline = runOf({ cases: [caseOf("x", 5, 5)] });
  const bad = (models: EvalModelUse[]) => runOf({ cases: [caseOf("x", 0, 5)], models });
  const fine = runOf({ cases: [caseOf("x", 5, 5)] });

  it("two regressed suites on one provider/model correlate; each hears only of its own", () => {
    const regressed = regressedSuitesOf([
      { name: "a", baseline, ran: bad([use("n", "gpt-4.1")]) },
      { name: "b", baseline, ran: bad([use("m", "gpt-4.1")]) },
      { name: "c", baseline, ran: bad([use("m", "claude")]) },
      { name: "d", baseline, ran: fine },
      { name: "e", baseline: undefined, ran: bad([use("m", "gpt-4.1")]) },
    ]);
    expect(regressed.map((one) => one.suite)).toEqual(["a", "b", "c"]);
    expect(correlationsOf(regressed, "a")).toEqual([
      { provider: "openai", model: "gpt-4.1", suites: ["a", "b"] },
    ]);
    expect(correlationsOf(regressed, "c")).toEqual([]);
    expect(correlationsOf(regressed, "d")).toEqual([]);
  });

  it("a suite that regressed on a model nobody else shares has nothing to correlate", () => {
    expect(
      correlationsOf(regressedSuitesOf([{ name: "a", baseline, ran: bad([use("n", "m")]) }]), "a"),
    ).toEqual([]);
  });

  it("a run that recorded no models adds none", () => {
    const regressed = regressedSuitesOf([
      { name: "a", baseline, ran: runOf({ cases: [caseOf("x", 0, 5)], models: undefined }) },
    ]);
    expect(regressed).toEqual([{ suite: "a", models: [] }]);
  });
});

describe("regressedAmong: the suites of --all, by the run beside each", () => {
  const baseline = runOf({ cases: [caseOf("x", 5, 5)] });
  const bad = (model: string) =>
    runOf({ cases: [caseOf("x", 0, 5)], models: [use("agent", model)] });
  const fine = runOf({ cases: [caseOf("x", 5, 5)] });

  it("holds each run to the baseline of the suite at its place, and names the suites that regressed with what they ran on", () => {
    const asked: string[] = [];
    const regressed = regressedAmong(
      [{ name: "a" }, { name: "b" }, { name: "c" }],
      [bad("m1"), fine, bad("m2")],
      (suite) => {
        asked.push(suite);
        return suite === "b" ? undefined : baseline;
      },
    );

    expect(asked).toEqual(["a", "b", "c"]);
    expect(regressed).toEqual([
      { suite: "a", models: [{ provider: "openai", model: "m1" }] },
      { suite: "c", models: [{ provider: "openai", model: "m2" }] },
    ]);
  });

  it("leaves out a run that has no suite beside it, and a suite with no baseline", () => {
    const asked: string[] = [];

    expect(
      regressedAmong([{ name: "a" }], [bad("m1"), bad("m2")], (suite) => {
        asked.push(suite);
        return baseline;
      }),
    ).toEqual([{ suite: "a", models: [{ provider: "openai", model: "m1" }] }]);
    expect(asked).toEqual(["a"]);
    expect(regressedAmong([{ name: "a" }], [bad("m1")], () => undefined)).toEqual([]);
    expect(regressedAmong([], [], () => baseline)).toEqual([]);
  });
});

describe("driftLines", () => {
  const assessment: EvalDriftAssessment = {
    kind: DriftClassification.SuspectedProviderDrift,
    sampleCount: { baseline: 10, candidate: 8 },
    confidenceLevel: 0.95,
    intervals: { baseline: { lower: 0.72, upper: 1 }, candidate: { lower: 0, upper: 0.32 } },
    unpinnedDependencies: [{ kind: "model-alias", name: "agent", detail: "gpt-4.1 is an alias" }],
    correlatedProviders: [{ provider: "openai", model: "gpt-4.1", suites: ["a", "b"] }],
    reason: "intervals-disjoint",
  };
  it("says the finding, the evidence, the correlation and what else may explain it — a suspicion, never a proof", () => {
    expect(driftLines(assessment)).toEqual([
      "drift: suspected-provider-drift (intervals-disjoint) — pass rate 72%–100% over 10 runs in the baseline, 0%–32% over 8 now (95% intervals); a suspicion, never a proof",
      "  regressed together on openai/gpt-4.1: a, b",
      "  may also explain it — model-alias agent: gpt-4.1 is an alias",
    ]);
  });
  it("says nothing without a finding, and no correlation line without one", () => {
    expect(driftLines(undefined)).toEqual([]);
    const { correlatedProviders: _unused, ...plain } = assessment;
    expect(driftLines(plain).filter((one) => one.includes("together"))).toEqual([]);
  });
  it("the table prints it after the counts", () => {
    const baseline = runOf({ cases: [caseOf("a", 10, 10)] });
    const ran = runOf({ cases: [caseOf("a", 0, 10)] });
    const lines = comparisonLines(
      withDrift(compareEvalRuns(baseline, ran, "b"), ran, baseline, []),
    );
    expect(lines.at(-2)).toContain("drift: suspected-provider-drift");
    expect(lines.at(-1)).toContain("may also explain it");
  });
});

describe("driftOfFailed: a failed approved case's finding", () => {
  const baseline = runOf({ cases: [caseOf("a", 10, 10), caseOf("flaky", 3, 10)] });
  const ran = runOf({ cases: [caseOf("a", 0, 10), caseOf("flaky", 0, 10), caseOf("new", 0, 10)] });
  const compared = { ...ran, baseline: compareEvalRuns(baseline, ran, "b") };

  it("a case that regressed against the baseline with the manifest unchanged is classified by its own passes", () => {
    expect(driftOfFailed(compared, "a", false, [])).toBe(
      DriftClassification.SuspectedProviderDrift,
    );
  });

  it("a changed manifest is the change's to answer for: the classifier is not asked", () => {
    expect(driftOfFailed(compared, "a", true, [])).toBeUndefined();
  });

  it("a failure with no baseline to measure it by, or one that did not regress against it, is told nothing", () => {
    expect(driftOfFailed(ran, "a", false, [])).toBeUndefined();
    expect(driftOfFailed(compared, "new", false, [])).toBeUndefined();
    expect(driftOfFailed(compared, "flaky", false, [])).toBeUndefined();
    expect(driftOfFailed(compared, "missing", false, [])).toBeUndefined();
  });

  it("a single regressed run of few is inconclusive, never a drift (AC1)", () => {
    const one = runOf({ cases: [caseOf("a", 0, 1)] });
    const was = runOf({ cases: [caseOf("a", 1, 1)] });
    const ranOne = { ...one, baseline: compareEvalRuns(was, one, "b") };
    expect(driftOfFailed(ranOne, "a", false, [])).toBe(DriftClassification.Inconclusive);
  });
});
