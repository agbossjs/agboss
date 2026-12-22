/**
 * #1703 AC2: what `--affected` decides of one suite — affected when the run is whole or a reason is given — and
 * whether its baseline predates feature versions (staleness unknown, never a reason).
 */
import { describe, expect, it } from "vitest";
import type { BaselineStanding, SuiteStanding } from "../../src/eval/affected.js";
import { suiteSelectionOf } from "../../src/eval/suite-selection.js";
import { caseOf, sectionOf } from "./baseline-fixtures.js";

const now = (features?: Record<string, string>): SuiteStanding => ({
  surfaces: {},
  incomplete: [],
  missing: [],
  runtime: { coreVersion: "1", ...(features === undefined ? {} : { features }) },
});
const standing = (features?: Record<string, string>): BaselineStanding => ({
  kind: "found",
  section: sectionOf([caseOf("a")], {
    surfaces: {},
    runtime: { coreVersion: "1", ...(features === undefined ? {} : { features }) },
  }),
});
const source = (baseline: BaselineStanding) => ({ file: "x.json", standing: baseline });

describe("#1703 AC2: suiteSelectionOf", () => {
  it("AC2: unaffected with no reason on a run that is not whole; affected by a reason or by a whole run", () => {
    const baseline = source(standing({ a: "1" }));

    expect(
      suiteSelectionOf("s", { isWhole: false, reasons: [], baseline, now: now({ a: "1" }) }),
    ).toEqual({
      suite: "s",
      isAffected: false,
      reasons: [],
      baseline,
    });
    expect(
      suiteSelectionOf("s", {
        isWhole: false,
        reasons: [{ code: "pending-rescore" }],
        baseline,
        now: now(),
      }).isAffected,
    ).toBe(true);
    expect(
      suiteSelectionOf("s", { isWhole: true, reasons: [], baseline, now: undefined }).isAffected,
    ).toBe(true);
  });

  it("AC2: a baseline made before feature versions, on a project that defines some, says its staleness is unknown", () => {
    const baseline = source(standing());

    expect(
      suiteSelectionOf("s", { isWhole: false, reasons: [], baseline, now: now({ a: "1" }) }),
    ).toEqual({ suite: "s", isAffected: false, reasons: [], baseline, isFeaturesUnknown: true });
  });

  it("AC2: nothing is unknown for a suite that was not stood (whole run), or whose project defines no feature", () => {
    const baseline = source(standing());

    expect(
      suiteSelectionOf("s", { isWhole: true, reasons: [], baseline, now: undefined }),
    ).not.toHaveProperty("isFeaturesUnknown");
    expect(
      suiteSelectionOf("s", { isWhole: false, reasons: [], baseline, now: now() }),
    ).not.toHaveProperty("isFeaturesUnknown");
  });
});
