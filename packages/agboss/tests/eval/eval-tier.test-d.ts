import { describe, expectTypeOf, it } from "vitest";
import type {
  EvalCase,
  EvalCaseMetrics,
  EvalCaseReport,
  EvalPareto,
  EvalRatchetNoiseFloor,
  EvalRunComparison,
  EvalRunPolicy,
  EvalRunReport,
  EvalSlicePath,
  EvalSuiteOptions,
} from "../../src/eval/index.js";
import type { EvalTier } from "../../src/eval/index.js";

/** #864: type pins of the tiers, the cohorts and the gates beyond the cases. */
describe("#864: type pins of the tier, the cohorts and the gates", () => {
  it("a case has a tier, tags and an invariant flag, each optional", () => {
    expectTypeOf<EvalCase["tier"]>().toEqualTypeOf<EvalTier | undefined>();
    expectTypeOf<EvalCase["tags"]>().toEqualTypeOf<readonly string[] | undefined>();
    expectTypeOf<EvalCase["isInvariant"]>().toEqualTypeOf<boolean | undefined>();
  });

  it("a suite declares slices over input., tenant. and execution. paths, a tolerance, Pareto budgets and a noise floor", () => {
    expectTypeOf<EvalSuiteOptions["slices"]>().toEqualTypeOf<
      Readonly<Record<string, EvalSlicePath>> | undefined
    >();
    expectTypeOf<EvalSuiteOptions["sliceTolerance"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<EvalSuiteOptions["pareto"]>().toEqualTypeOf<EvalPareto | undefined>();
    expectTypeOf<EvalSuiteOptions["ratchetNoiseFloor"]>().toEqualTypeOf<
      EvalRatchetNoiseFloor | undefined
    >();
    expectTypeOf<"input.region">().toExtend<EvalSlicePath>();
    expectTypeOf<"tenant.plan">().toExtend<EvalSlicePath>();
    // @ts-expect-error a slice reads the case's input, tenant or execution, nothing else
    expectTypeOf<"output.region">().toExtend<EvalSlicePath>();
  });

  it("a report carries each case's tier, cohorts, invariant flag and metrics, and the run's tier and policy", () => {
    expectTypeOf<EvalCaseReport["tier"]>().toEqualTypeOf<EvalTier | undefined>();
    expectTypeOf<EvalCaseReport["cohorts"]>().toEqualTypeOf<readonly string[] | undefined>();
    expectTypeOf<EvalCaseReport["metrics"]>().toEqualTypeOf<EvalCaseMetrics | undefined>();
    expectTypeOf<EvalRunReport["tier"]>().toEqualTypeOf<EvalTier | undefined>();
    expectTypeOf<EvalRunReport["policy"]>().toEqualTypeOf<EvalRunPolicy | undefined>();
  });

  it("a comparison with a baseline that keeps no time has none", () => {
    expectTypeOf<EvalRunComparison["startedAt"]>().toEqualTypeOf<Date | undefined>();
  });
});
