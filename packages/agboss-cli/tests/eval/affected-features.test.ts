/**
 * #1703 (Spec answers 2, point 3): an eval baseline records the version of every decision feature the project
 * defined when it was measured; a feature that changed (or is gone) since makes the suite affected, naming the
 * features. A baseline recorded before feature versions says "staleness unknown" once and never fails the gate.
 */
import { describe, expect, it } from "vitest";
import {
  affectedReasonsOf,
  featuresUnknownOf,
  reasonsLineOf,
  type BaselineStanding,
  type SuiteStanding,
} from "../../src/eval/affected.js";
import { caseOf, sectionOf } from "./baseline-fixtures.js";

const now = (features?: Record<string, string>): SuiteStanding => ({
  surfaces: {},
  incomplete: [],
  missing: [],
  runtime: { coreVersion: "1", ...(features === undefined ? {} : { features }) },
});
const recorded = (features?: Record<string, string>): BaselineStanding => ({
  kind: "found",
  section: sectionOf([caseOf("a")], {
    surfaces: {},
    runtime: { coreVersion: "1", ...(features === undefined ? {} : { features }) },
  }),
});

describe("#1703 AC2: eval staleness per feature", () => {
  it("AC2: the same versions leave the suite unaffected", () => {
    expect(affectedReasonsOf(now({ a: "1", b: "2" }), recorded({ a: "1", b: "2" }))).toEqual([]);
  });

  it("AC2: a changed feature makes it affected, naming that feature only", () => {
    const reasons = affectedReasonsOf(now({ a: "1", b: "3" }), recorded({ a: "1", b: "2" }));

    expect(reasons).toEqual([{ code: "feature-changed", features: ["b"] }]);
    expect(reasonsLineOf(reasons)).toBe("the decision features b changed since it was measured");
  });

  it("AC2: a feature that is gone is a change; a feature added since is not", () => {
    expect(affectedReasonsOf(now({ a: "1" }), recorded({ a: "1", b: "2" }))).toEqual([
      { code: "feature-changed", features: ["b"] },
    ]);
    expect(affectedReasonsOf(now({ a: "1", c: "9" }), recorded({ a: "1" }))).toEqual([]);
  });

  it("AC2: a baseline made before feature versions is not stale for them: its staleness is unknown, once", () => {
    const baseline = recorded();

    expect(affectedReasonsOf(now({ a: "1" }), baseline)).toEqual([]);
    expect(featuresUnknownOf(now({ a: "1" }), baseline)).toBe(true);
  });

  it("AC2: nothing is unknown where the project has no feature, or the baseline knows them, or there is none", () => {
    expect(featuresUnknownOf(now(), recorded())).toBe(false);
    expect(featuresUnknownOf(now({ a: "1" }), recorded({ a: "1" }))).toBe(false);
    expect(featuresUnknownOf(now({ a: "1" }), { kind: "none", tier: "core" })).toBe(false);
  });

  it("AC2: several changed features are named in order, whatever order the baseline kept them in", () => {
    const reasons = affectedReasonsOf(
      now({ a: "9", m: "1", z: "9" }),
      recorded({ z: "1", m: "1", a: "1" }),
    );

    expect(reasons).toEqual([{ code: "feature-changed", features: ["a", "z"] }]);
    expect(reasonsLineOf(reasons)).toBe("the decision features a, z changed since it was measured");
  });

  it("AC2: a project that defines no feature any more has every recorded feature gone", () => {
    expect(affectedReasonsOf(now(), recorded({ a: "1" }))).toEqual([
      { code: "feature-changed", features: ["a"] },
    ]);
  });
});
