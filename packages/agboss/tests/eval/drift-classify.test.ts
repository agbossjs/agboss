/** #866 AC1, decision 126 — a regression is told as a regression, a suspicion or an open question; never as a proof. */
import { describe, expect, it } from "vitest";
import {
  classifyRegression,
  DEFAULT_DRIFT_MIN_SAMPLES,
  DRIFT_CONFIDENCE_LEVEL,
  DriftClassification,
  type CorrelatedProvider,
  type RegressionFacts,
  type UnpinnedDependency,
} from "../../src/eval/drift/index.js";

const facts = (more: Partial<RegressionFacts> = {}): RegressionFacts => ({
  manifestChanged: false,
  baseline: { passed: 10, executed: 10 },
  candidate: { passed: 0, executed: 10 },
  unpinnedDependencies: [],
  correlatedProviders: [],
  ...more,
});
const together: CorrelatedProvider = { provider: "openai", model: "gpt-4.1", suites: ["a", "b"] };
const alias: UnpinnedDependency = { kind: "model-alias", name: "agent", detail: "gpt-4.1" };

describe("classifyRegression", () => {
  it("a drop beyond the baseline's variance with the manifest unchanged is a SUSPECTED drift, with its evidence", () => {
    const found = classifyRegression(facts({ unpinnedDependencies: [alias] }));
    expect(found.kind).toBe(DriftClassification.SuspectedProviderDrift);
    expect(found.reason).toBe("intervals-disjoint");
    expect(found.sampleCount).toEqual({ baseline: 10, candidate: 10 });
    expect(found.confidenceLevel).toBe(DRIFT_CONFIDENCE_LEVEL);
    expect(found.confidenceLevel).toBe(0.95);
    expect(found.intervals.baseline.lower).toBeGreaterThan(found.intervals.candidate.upper);
    expect(found.unpinnedDependencies).toEqual([alias]);
    expect(found).not.toHaveProperty("correlatedProviders");
  });

  it("one regressed run of few is INCONCLUSIVE with its sample count and uncertainty, never a drift (AC1)", () => {
    const found = classifyRegression(
      facts({ baseline: { passed: 1, executed: 1 }, candidate: { passed: 0, executed: 1 } }),
    );
    expect(found.kind).toBe(DriftClassification.Inconclusive);
    expect(found.reason).toBe("insufficient-samples");
    expect(found.sampleCount).toEqual({ baseline: 1, candidate: 1 });
    expect(found.intervals.candidate.upper).toBeGreaterThan(found.intervals.baseline.lower);
  });

  it("the minimum is of BOTH sides: 4 on either is too few, 5 on both is enough", () => {
    const at = (baseline: number, candidate: number) =>
      classifyRegression(
        facts({
          baseline: { passed: baseline, executed: baseline },
          candidate: { passed: 0, executed: candidate },
        }),
      );
    expect(DEFAULT_DRIFT_MIN_SAMPLES).toBe(5);
    expect(at(4, 10).reason).toBe("insufficient-samples");
    expect(at(10, 4).reason).toBe("insufficient-samples");
    expect(at(5, 5).kind).toBe(DriftClassification.SuspectedProviderDrift);
    expect(at(5, 5).reason).toBe("intervals-disjoint");
  });

  it("a minimum the suite raises moves the bar", () => {
    const found = classifyRegression(facts({ minSampleCount: 11 }));
    expect(found.kind).toBe(DriftClassification.Inconclusive);
    expect(found.reason).toBe("insufficient-samples");
    expect(classifyRegression(facts({ minSampleCount: 10 })).kind).toBe(
      DriftClassification.SuspectedProviderDrift,
    );
  });

  it("a minimum under 5 or no whole number is refused", () => {
    for (const bad of [4, 0, -1, 5.5, Number.NaN])
      expect(() => classifyRegression(facts({ minSampleCount: bad }))).toThrow(RangeError);
    expect(() => classifyRegression(facts({ minSampleCount: 4 }))).toThrow(
      /minSampleCount is a whole number from 5, got 4/,
    );
  });

  it("overlapping intervals are inconclusive: the drop may be noise", () => {
    const found = classifyRegression(
      facts({ baseline: { passed: 8, executed: 10 }, candidate: { passed: 6, executed: 10 } }),
    );
    expect(found.kind).toBe(DriftClassification.Inconclusive);
    expect(found.reason).toBe("intervals-overlap");
  });

  it("intervals that only touch are not disjoint: the candidate's upper bound must be BELOW the baseline's lower", () => {
    const found = classifyRegression(
      facts({ baseline: { passed: 5, executed: 5 }, candidate: { passed: 0, executed: 5 } }),
    );
    // 5/5 lower = 0.5655, 0/5 upper = 0.4345
    expect(found.reason).toBe("intervals-disjoint");
    const same = classifyRegression(
      facts({ baseline: { passed: 3, executed: 10 }, candidate: { passed: 3, executed: 10 } }),
    );
    expect(same.reason).toBe("intervals-overlap");
  });

  it("suites that share a model and regressed together are a suspicion even where the intervals overlap or the samples are few", () => {
    const overlap = classifyRegression(
      facts({
        baseline: { passed: 8, executed: 10 },
        candidate: { passed: 6, executed: 10 },
        correlatedProviders: [together],
      }),
    );
    expect(overlap.kind).toBe(DriftClassification.SuspectedProviderDrift);
    expect(overlap.reason).toBe("correlated-regression");
    expect(overlap.correlatedProviders).toEqual([together]);
    const few = classifyRegression(
      facts({
        baseline: { passed: 1, executed: 1 },
        candidate: { passed: 0, executed: 1 },
        correlatedProviders: [together],
      }),
    );
    expect(few.kind).toBe(DriftClassification.SuspectedProviderDrift);
    // when the intervals part, that is the reason, and the correlation is still listed
    const both = classifyRegression(facts({ correlatedProviders: [together] }));
    expect(both.reason).toBe("intervals-disjoint");
    expect(both.correlatedProviders).toEqual([together]);
  });

  it("a changed manifest is a RegressionDetected: the change is the first suspect, the provider is not blamed", () => {
    const found = classifyRegression(
      facts({ manifestChanged: true, correlatedProviders: [together] }),
    );
    expect(found.kind).toBe(DriftClassification.RegressionDetected);
    expect(found.reason).toBe("manifest-changed");
    expect(found.sampleCount).toEqual({ baseline: 10, candidate: 10 });
  });

  it("an unreliable judge comes first, over a changed manifest and over every other evidence", () => {
    for (const manifestChanged of [true, false]) {
      const found = classifyRegression(
        facts({ judgeUnreliable: true, manifestChanged, correlatedProviders: [together] }),
      );
      expect(found.kind).toBe(DriftClassification.Inconclusive);
      expect(found.reason).toBe("judge-unreliable");
    }
    expect(classifyRegression(facts({ judgeUnreliable: false })).kind).toBe(
      DriftClassification.SuspectedProviderDrift,
    );
  });

  it("no classification is ever a CONFIRMED drift: the enum has no such member", () => {
    expect(Object.values(DriftClassification).sort()).toEqual([
      "RegressionDetected",
      "inconclusive",
      "suspected-provider-drift",
    ]);
  });

  it("counts that are no counts are refused: a classifier that guessed would blame a provider", () => {
    expect(() => classifyRegression(facts({ baseline: { passed: 11, executed: 10 } }))).toThrow(
      RangeError,
    );
    expect(() => classifyRegression(facts({ candidate: { passed: 0, executed: 2.5 } }))).toThrow(
      RangeError,
    );
  });

  it("the alternative explanations ride along with every finding, whichever it is", () => {
    for (const more of [
      { manifestChanged: true },
      { judgeUnreliable: true },
      { baseline: { passed: 1, executed: 1 } },
      {},
    ])
      expect(
        classifyRegression(facts({ ...more, unpinnedDependencies: [alias] })).unpinnedDependencies,
      ).toEqual([alias]);
  });
});
