/**
 * #864 (security review): every field of a suite that loosens its regression gates is part of its protected
 * policy surface — changing one makes the policy stale, so it cannot be changed without a signature.
 */
import { describe, expect, it } from "vitest";
import { suitePolicySurfaceOf } from "../../src/eval/surface/suite-surface.js";
import { EvalCascade } from "../../src/eval/suite/checks.js";

const base = { name: "desk-eval-suite", judges: [], cascade: EvalCascade.StopAtFirstFailure };
const hashOf = (over: object): string => suitePolicySurfaceOf({ ...base, ...over }).hash;

describe("#864: the gate fields of a suite are protected", () => {
  it("each of slices, sliceTolerance, driftMinSamples, pareto and ratchetNoiseFloor changes the policy's hash", () => {
    const plain = hashOf({});
    const variants = [
      { slices: { region: "input.region" } },
      { sliceTolerance: 0.1 },
      { driftMinSamples: 20 },
      { pareto: { maxCostDelta: 0.2, maxTokenDelta: 0.2 } },
      { ratchetNoiseFloor: { cost: 0.5 } },
    ];
    const hashes = variants.map(hashOf);

    expect(hashes.every((one) => one !== plain)).toBe(true);
    expect(new Set(hashes).size).toBe(variants.length);
  });

  it("loosening the drift minimum is a change: it lowers the bar of a verdict of drift (#866)", () => {
    expect(hashOf({ driftMinSamples: 20 })).not.toBe(hashOf({ driftMinSamples: 5 }));
  });

  it("loosening a value is a change too", () => {
    expect(hashOf({ pareto: { maxCostDelta: 0.2, maxTokenDelta: 0.2 } })).not.toBe(
      hashOf({ pareto: { maxCostDelta: 0.9, maxTokenDelta: 0.2 } }),
    );
    expect(hashOf({ ratchetNoiseFloor: { latency: 0.15 } })).not.toBe(
      hashOf({ ratchetNoiseFloor: { latency: 5 } }),
    );
  });
});
