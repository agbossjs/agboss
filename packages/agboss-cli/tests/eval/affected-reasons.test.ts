/**
 * #863, #1467: what a person reads of why a suite is affected — every reason in its own words — and the order and the
 * restraint of the reasons themselves.
 */
import { describe, expect, it } from "vitest";
import {
  affectedReasonsOf,
  reasonsLineOf,
  type AffectedReason,
  type BaselineStanding,
  type SuiteStanding,
} from "../../src/eval/affected.js";
import { caseOf, sectionOf } from "./baseline-fixtures.js";

const standing = (over: Partial<SuiteStanding> = {}): SuiteStanding => ({
  surfaces: {},
  incomplete: [],
  missing: [],
  runtime: { coreVersion: "1" },
  ...over,
});
const found = (over: Parameters<typeof sectionOf>[1] = {}): BaselineStanding => ({
  kind: "found",
  section: sectionOf([caseOf("a")], { surfaces: {}, runtime: { coreVersion: "1" }, ...over }),
});

describe("reasonsLineOf", () => {
  it.each<[AffectedReason, string]>([
    [{ code: "no-baseline", tier: "core" }, "it has no core baseline"],
    [{ code: "baseline-unreadable", message: "bad json" }, "its baseline cannot be read: bad json"],
    [
      { code: "baseline-modified" },
      "its baseline in the working tree is not the one at the base ref",
    ],
    [{ code: "pending-rescore" }, "its baseline waits for a rescore"],
    [
      { code: "surface-unhashable", message: "a function" },
      "a surface cannot be hashed: a function",
    ],
    [
      { code: "closure-incomplete", classes: ["A", "B"] },
      "the analyzer cannot see all the code of A, B (a dynamic import)",
    ],
    [{ code: "closure-missing", classes: ["C", "D"] }, "the project's files do not reach C, D"],
    [{ code: "runtime-unrecorded" }, "its baseline records no core version or lockfile digest"],
    [
      { code: "runtime-changed", part: "lockfileDigest", recorded: "a", current: "b" },
      "lockfileDigest changed",
    ],
  ])("says %j as one sentence", (reason, sentence) => {
    expect(reasonsLineOf([reason])).toBe(sentence);
  });

  it("joins the reasons with a semicolon, and says nothing for none", () => {
    expect(
      reasonsLineOf([{ code: "pending-rescore" }, { code: "no-baseline", tier: "full" }]),
    ).toBe("its baseline waits for a rescore; it has no full baseline");
    expect(reasonsLineOf([])).toBe("");
  });
});

describe("affectedReasonsOf", () => {
  it("names the classes the analyzer could not see, sorted, and leaves the standing as it was", () => {
    const now = standing({ incomplete: ["Z", "A"], missing: ["Y", "B"] });

    expect(affectedReasonsOf(now, found())).toEqual([
      { code: "closure-incomplete", classes: ["A", "Z"] },
      { code: "closure-missing", classes: ["B", "Y"] },
    ]);
    expect(now.incomplete).toEqual(["Z", "A"]);
    expect(now.missing).toEqual(["Y", "B"]);
  });

  it("says a surface cannot be hashed, and then does not also say that surfaces changed", () => {
    const reasons = affectedReasonsOf(
      standing({ unhashable: "a function", surfaces: {} }),
      found({ surfaces: { "case:s/a": "h" } }),
    );

    expect(reasons).toEqual([{ code: "surface-unhashable", message: "a function" }]);
  });

  it("says a surface changed when the baseline was measured on another one", () => {
    const reasons = affectedReasonsOf(
      standing({ surfaces: { "case:s/a": "new" } }),
      found({ surfaces: { "case:s/a": "old" } }),
    );

    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatchObject({ code: "surface-changed", itemId: "case:s/a" });
  });

  it("stops at a missing or unreadable baseline, after the reasons of the standing", () => {
    expect(
      affectedReasonsOf(standing({ unhashable: "x" }), { kind: "none", tier: "core" }),
    ).toEqual([
      { code: "surface-unhashable", message: "x" },
      { code: "no-baseline", tier: "core" },
    ]);
    expect(affectedReasonsOf(standing(), { kind: "unreadable", message: "m" })).toEqual([
      { code: "baseline-unreadable", message: "m" },
    ]);
  });

  it("says the baseline waits for a rescore, and what part of the runtime changed", () => {
    const reasons = affectedReasonsOf(
      standing({ runtime: { coreVersion: "2", lockfileDigest: "l" } }),
      found({ pendingRescore: true, runtime: { coreVersion: "1", lockfileDigest: "l" } }),
    );

    expect(reasons).toEqual([
      { code: "pending-rescore" },
      { code: "runtime-changed", part: "coreVersion", recorded: "1", current: "2" },
    ]);
  });

  it("says a baseline that recorded no runtime is not comparable, and is silent when everything is the same", () => {
    const section = found();
    expect(
      affectedReasonsOf(standing(), {
        kind: "found",
        section: {
          ...(section.kind === "found" ? section.section : sectionOf([])),
          runtime: undefined,
        },
      }),
    ).toEqual([{ code: "runtime-unrecorded" }]);
    expect(affectedReasonsOf(standing(), found())).toEqual([]);
  });
});
