/**
 * #864: the cohorts of a case — the suite's `*`, its tags, its invariant flag and the slices of the suite —
 * and the tiers a run covers.
 */
import { describe, expect, it } from "vitest";
import { evalCase, turn } from "../../src/eval/index.js";
import {
  ALL_COHORT,
  cohortsOf,
  isSlicePath,
  INVARIANT_COHORT,
} from "../../src/eval/suite/cohorts.js";
import { casesOfTier, labelsOf } from "../../src/eval/run/case-labels.js";
import { EvalTier, tierOf } from "../../src/eval/suite/tier.js";

const ask = (text: string, over: Record<string, unknown> = {}) =>
  evalCase({
    name: text,
    turns: [turn({ text, region: "eu", count: 3, nested: { plan: "pro" } })],
    ...over,
  });

describe("#864: cohortsOf", () => {
  it("every case is in the suite's cohort, sorted, each once", () => {
    expect(cohortsOf({}, ask("a"))).toEqual([ALL_COHORT]);
  });

  it("a tag written as <dimension>:<value> is the cohort, a bare word is tag:<word>", () => {
    const written = ask("a", { tags: ["region:eu", "refund", "refund"] });

    expect(cohortsOf({}, written)).toEqual(["*", "region:eu", "tag:refund"]);
  });

  it("an invariant is in invariant:true", () => {
    expect(cohortsOf({}, ask("a", { isInvariant: true }))).toEqual([INVARIANT_COHORT, "*"].sort());
  });

  it("a slice reads the last turn's input, the case's tenant over the suite's, the execution's values", () => {
    const suite = {
      slices: {
        region: "input.region",
        plan: "tenant.plan",
        user: "execution.userId",
        deep: "input.nested.plan",
      },
      tenant: { plan: "free" },
      execution: { userId: "u-1" },
    };
    const own = ask("a", { tenant: { plan: "pro" } });

    expect(cohortsOf(suite, own)).toEqual(["*", "deep:pro", "plan:pro", "region:eu", "user:u-1"]);
    expect(cohortsOf(suite, ask("b"))).toContain("plan:free");
  });

  it("a missing, null or non-primitive value is <dimension>:_unset, never dropped", () => {
    const suite = { slices: { gone: "input.gone", object: "input.nested", number: "input.count" } };

    expect(cohortsOf(suite, ask("a"))).toEqual(["*", "gone:_unset", "number:3", "object:_unset"]);
  });

  it("a slice path is input., tenant. or execution. and a dotted path of fields", () => {
    for (const ok of ["input.region", "tenant.plan", "execution.a.b_c"])
      expect(isSlicePath(ok)).toBe(true);
    for (const bad of ["region", "output.region", "input.", "input..a", "input.a-b", 4, undefined])
      expect(isSlicePath(bad)).toBe(false);
  });
});

describe("#864: tiers", () => {
  const core = ask("core");
  const full = ask("full", { tier: EvalTier.Full });

  it("a case that says nothing is core", () => {
    expect(tierOf(core)).toBe(EvalTier.Core);
    expect(tierOf(full)).toBe(EvalTier.Full);
  });

  it("a core run covers the core cases, a full run (the default) every case", () => {
    expect(casesOfTier([core, full], EvalTier.Core)).toEqual([core]);
    expect(casesOfTier([core, full], EvalTier.Full)).toEqual([core, full]);
    expect(casesOfTier([core, full], undefined)).toEqual([core, full]);
  });

  it("a case's report is labelled with its tier, cohorts and, when set, its invariant flag", () => {
    expect(labelsOf({}, full)).toEqual({ tier: "full", cohorts: ["*"] });
    expect(labelsOf({}, ask("i", { isInvariant: true }))).toEqual({
      tier: "core",
      cohorts: [INVARIANT_COHORT, "*"].sort(),
      isInvariant: true,
    });
  });
});
