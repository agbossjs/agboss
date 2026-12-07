/** #866 — what the eval stage says of a regression: `result.drift`, and the gate's `driftMinSamples` as a floor. */
import { describe, expect, it } from "vitest";
import {
  DriftClassification,
  type EvalDriftAssessment,
  type EvalRunReport,
} from "@agboss/core/eval";
import { driftOfStage } from "../../src/eval/drift-cli.js";
import { flooredOf } from "../../src/eval/run-all-settle.js";

const assessment: EvalDriftAssessment = {
  kind: DriftClassification.SuspectedProviderDrift,
  sampleCount: { baseline: 10, candidate: 10 },
  confidenceLevel: 0.95,
  intervals: { baseline: { lower: 0.7, upper: 1 }, candidate: { lower: 0, upper: 0.3 } },
  unpinnedDependencies: [],
  reason: "intervals-disjoint",
};
const report = (suite: string, more: Partial<EvalRunReport>): EvalRunReport =>
  ({ suite, ...more }) as EvalRunReport;
const policy = (driftMinSamples?: number): EvalRunReport["policy"] => ({
  sliceTolerance: 0,
  ratchetNoiseFloor: { cost: 0, tokens: 0, latency: 0 },
  ...(driftMinSamples === undefined ? {} : { driftMinSamples }),
});

describe("result.drift", () => {
  it("lists the suites whose comparison carries a finding, and no other", () => {
    const found = driftOfStage([
      report("a", { baseline: { drift: assessment } as EvalRunReport["baseline"] }),
      report("b", { baseline: {} as EvalRunReport["baseline"] }),
      report("c", {}),
    ]);
    expect(found).toEqual([{ suite: "a", drift: assessment }]);
  });
});

describe("the gate's driftMinSamples", () => {
  it("is a floor: the higher of the gate's and the suite's own stands", () => {
    expect(flooredOf(report("a", { policy: policy() }), 12).policy?.driftMinSamples).toBe(12);
    expect(flooredOf(report("a", { policy: policy(20) }), 12).policy?.driftMinSamples).toBe(20);
    expect(flooredOf(report("a", { policy: policy(7) }), 12).policy?.driftMinSamples).toBe(12);
  });
  it("changes nothing without a floor or without a policy on the run", () => {
    const one = report("a", { policy: policy(7) });
    expect(flooredOf(one, undefined)).toBe(one);
    const bare = report("a", {});
    expect(flooredOf(bare, 12)).toBe(bare);
  });
});
