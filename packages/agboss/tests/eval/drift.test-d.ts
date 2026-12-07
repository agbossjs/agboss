import { describe, expectTypeOf, it } from "vitest";
import {
  DriftClassification,
  type CorrelatedProvider,
  type EvalDriftAssessment,
  type EvalRunComparison,
  type EvalRunPolicy,
  type EvalSuiteOptions,
  type PassRateInterval,
  type UnpinnedDependency,
} from "../../src/eval/index.js";
import { FailureAttribution, type FailureFacts } from "../../src/eval/intent/index.js";

/** #866: type pins of the three findings and the evidence they carry. */
describe("#866: type pins of the drift classification", () => {
  it("the findings are a closed set with no confirmed drift", () => {
    expectTypeOf<`${DriftClassification}`>().toEqualTypeOf<
      "RegressionDetected" | "suspected-provider-drift" | "inconclusive"
    >();
  });

  it("a comparison may carry the assessment; the assessment names its evidence", () => {
    expectTypeOf<EvalRunComparison["drift"]>().toEqualTypeOf<EvalDriftAssessment | undefined>();
    expectTypeOf<EvalDriftAssessment["kind"]>().toEqualTypeOf<DriftClassification>();
    expectTypeOf<EvalDriftAssessment["confidenceLevel"]>().toEqualTypeOf<0.95>();
    expectTypeOf<EvalDriftAssessment["sampleCount"]>().toEqualTypeOf<{
      readonly baseline: number;
      readonly candidate: number;
    }>();
    expectTypeOf<EvalDriftAssessment["intervals"]["baseline"]>().toEqualTypeOf<PassRateInterval>();
    expectTypeOf<EvalDriftAssessment["unpinnedDependencies"]>().toEqualTypeOf<
      readonly UnpinnedDependency[]
    >();
    expectTypeOf<EvalDriftAssessment["correlatedProviders"]>().toEqualTypeOf<
      readonly CorrelatedProvider[] | undefined
    >();
    expectTypeOf<EvalDriftAssessment["reason"]>().toEqualTypeOf<
      | "judge-unreliable"
      | "manifest-changed"
      | "insufficient-samples"
      | "intervals-disjoint"
      | "correlated-regression"
      | "intervals-overlap"
    >();
  });

  it("an unpinned dependency is one of the seven kinds", () => {
    expectTypeOf<UnpinnedDependency["kind"]>().toEqualTypeOf<
      "model-alias" | "rag" | "live-tool" | "live-mcp" | "live-a2a" | "live-action" | "live-channel"
    >();
  });

  it("a suite sets its drift minimum and the run records it", () => {
    expectTypeOf<EvalSuiteOptions["driftMinSamples"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<EvalRunPolicy["driftMinSamples"]>().toEqualTypeOf<number | undefined>();
  });

  it("the case attribution is renamed and gains Inconclusive; the boolean fact is gone", () => {
    expectTypeOf<FailureFacts["drift"]>().toEqualTypeOf<DriftClassification | undefined>();
    // @ts-expect-error `ProviderDrift` is `SuspectedProviderDrift` now: a suspicion is never a verdict
    expectTypeOf(FailureAttribution.ProviderDrift).toBeString();
    // @ts-expect-error the boolean `providerDrift` fact is the classifier's `drift` now
    expectTypeOf<FailureFacts["providerDrift"]>().toBeBoolean();
    expectTypeOf<`${FailureAttribution.SuspectedProviderDrift}`>().toEqualTypeOf<"suspected-provider-drift">();
    expectTypeOf<`${FailureAttribution.Inconclusive}`>().toEqualTypeOf<"inconclusive">();
  });
});
