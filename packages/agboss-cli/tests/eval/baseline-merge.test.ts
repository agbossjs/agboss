/**
 * #864: a baseline written from a run — a `core` run writes the `core` section and leaves `full` as it is,
 * a `full` run writes both; no timestamp; the surfaces each section was measured against.
 */
import { describe, expect, it } from "vitest";
import {
  EVAL_RUN_KIND,
  EVAL_RUN_SCHEMA_VERSION,
  EvalCascade,
  EvalRunMode,
  EvalTier,
  type EvalCaseReport,
  type EvalRunReport,
} from "@agboss/core/eval";
import { usd } from "@agboss/core/units";
import { baselineTextOf } from "../../src/eval/baseline-compact.js";
import { mergedBaselineOf as mergedWithWritten } from "../../src/eval/baseline-merge.js";
import { baselineOf, caseOf, sectionOf } from "./baseline-fixtures.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { ComponentKind } from "@agboss/core";
import type { EvalModelUse } from "@agboss/core/eval";

const reportCase = (name: string, tier: EvalTier): EvalCaseReport => ({
  name,
  caseHash: `hash-${name}`,
  planned: 2,
  executed: 2,
  passed: 2,
  failed: 0,
  skipped: 0,
  passAtK: true,
  passHatK: true,
  isUnstable: false,
  runResults: [],
  tier,
  cohorts: ["*"],
});

const reportOf = (cases: readonly EvalCaseReport[]): EvalRunReport => ({
  kind: EVAL_RUN_KIND,
  schemaVersion: EVAL_RUN_SCHEMA_VERSION,
  suite: "desk-eval-suite",
  application: { name: "desk-application", version: "9.9.9" },
  workflow: { name: "desk-workflow", version: "1.0.0" },
  configHash: "config-2",
  start: "desk-workflow-start",
  runs: 2,
  mode: EvalRunMode.StabilityMeasurement,
  cascade: EvalCascade.StopAtFirstFailure,
  startedAt: new Date("2031-01-01T00:00:00Z"),
  endedAt: new Date("2031-01-01T00:00:05Z"),
  cases,
  summary: {
    cases: cases.length,
    passAtK: cases.length,
    passAtKUnknown: 0,
    plannedRuns: cases.length * 2,
    executedRuns: cases.length * 2,
    skippedRuns: 0,
    passHatK: cases.length,
    passHatKUnknown: 0,
    unstable: 0,
    judgeCalls: 0,
    skippedByCascade: 0,
  },
  spend: { executionUsd: usd(0), judgeUsd: usd(0), totalUsd: usd(0) },
});

const SURFACES = {
  "suite-policy:desk-eval-suite": "policy-1",
  "judge:quotes": "judge-1",
  "case:desk-eval-suite/core-a": "c-a",
  "case:desk-eval-suite/full-b": "c-b",
};

const mergedBaselineOf = (...args: Parameters<typeof mergedWithWritten>) =>
  mergedWithWritten(...args).baseline;

describe("#864: mergedBaselineOf", () => {
  const cases = [reportCase("core-a", EvalTier.Core), reportCase("full-b", EvalTier.Full)];

  it("a full run writes both sections: full has every case, core the core ones, each with its own surfaces", () => {
    const merged = mergedBaselineOf(reportOf(cases), EvalTier.Full, { surfaces: SURFACES });

    expect(merged.sections.full?.cases.map((one) => one.caseId)).toEqual(["core-a", "full-b"]);
    expect(merged.sections.core?.cases.map((one) => one.caseId)).toEqual(["core-a"]);
    expect(Object.keys(merged.sections.core?.surfaces ?? {})).toEqual([
      "case:desk-eval-suite/core-a",
      "judge:quotes",
      "suite-policy:desk-eval-suite",
    ]);
    expect(Object.keys(merged.sections.full?.surfaces ?? {})).toHaveLength(4);
    expect(merged.sections.core?.summary.cases).toBe(1);
  });

  it("a core run writes the core section and leaves the full one as it was — its cases and its surfaces", () => {
    const existing = baselineOf({
      full: sectionOf([caseOf("core-a"), caseOf("full-b", { tier: EvalTier.Full })], {
        surfaces: { ...SURFACES },
      }),
    });

    const merged = mergedBaselineOf(reportOf(cases.slice(0, 1)), EvalTier.Core, {
      surfaces: SURFACES,
      existing,
    });

    expect(merged.sections.full).toBe(existing.sections.full);
    expect(merged.sections.core?.cases.map((one) => one.caseId)).toEqual(["core-a"]);
  });

  it("the full section waits for a rescore once the suite's policy or a judge moved under it", () => {
    const existing = baselineOf({
      full: sectionOf([caseOf("core-a")], { surfaces: { ...SURFACES } }),
    });

    const policyMoved = mergedBaselineOf(reportOf(cases.slice(0, 1)), EvalTier.Core, {
      surfaces: { ...SURFACES, "suite-policy:desk-eval-suite": "policy-2" },
      existing,
    });
    const judgeMoved = mergedBaselineOf(reportOf(cases.slice(0, 1)), EvalTier.Core, {
      surfaces: { ...SURFACES, "judge:quotes": "judge-2" },
      existing,
    });
    const onlyACase = mergedBaselineOf(reportOf(cases.slice(0, 1)), EvalTier.Core, {
      surfaces: { ...SURFACES, "case:desk-eval-suite/core-a": "c-a-2" },
      existing,
    });

    expect(policyMoved.sections.full?.pendingRescore).toBe(true);
    expect(judgeMoved.sections.full?.pendingRescore).toBe(true);
    expect(onlyACase.sections.full?.pendingRescore).toBeUndefined();
    // the provenance stays what it was: the surfaces the full section was measured against
    expect(policyMoved.sections.full?.surfaces["suite-policy:desk-eval-suite"]).toBe("policy-1");
  });

  it("a core run with no full section before writes none", () => {
    const merged = mergedBaselineOf(reportOf(cases.slice(0, 1)), EvalTier.Core, {
      surfaces: SURFACES,
    });

    expect(merged.sections.full).toBeUndefined();
  });

  it("the file has no timestamp and no version of the application: the same run is the same text", () => {
    const text = baselineTextOf(
      mergedBaselineOf(reportOf(cases), EvalTier.Full, { surfaces: SURFACES }),
    );

    expect(text).not.toContain("2031");
    expect(text).not.toContain("9.9.9");
    expect(text).not.toMatch(/startedAt|endedAt/u);
    expect(text.endsWith("}\n")).toBe(true);
    expect(
      baselineTextOf(mergedBaselineOf(reportOf(cases), EvalTier.Full, { surfaces: SURFACES })),
    ).toBe(text);
  });
});

describe("#1467: what a section records of the run besides its cases", () => {
  const cases = [reportCase("core-a", EvalTier.Core), reportCase("full-b", EvalTier.Full)];
  const use = asFixture<EvalModelUse>({
    component: "desk-agent",
    kind: ComponentKind.Agent,
    model: "m",
    provider: "p",
  });
  const waiver = { recordId: "r-1", expiresAt: "2031-07-01T00:00:00.000Z" };

  const target = { name: "desk-agent", kind: "agent" };

  it("keeps the profile, the models, the judges and the target a run had, in every section it writes", () => {
    const report = asFixture<EvalRunReport>({
      ...reportOf(cases),
      profile: "ci",
      models: [use],
      judges: [use],
      target: asFixture<EvalRunReport["target"]>(target),
    });

    const merged = mergedBaselineOf(report, EvalTier.Full, { surfaces: SURFACES });

    expect(merged.target).toEqual(target);
    for (const name of ["core", "full"] as const) {
      expect(merged.sections[name]).toMatchObject({ profile: "ci", models: [use], judges: [use] });
    }
  });

  it("has none of them when the run had none, and no empty waivers", () => {
    const merged = mergedBaselineOf(reportOf(cases), EvalTier.Full, {
      surfaces: SURFACES,
      waivers: [],
    });

    expect(merged).not.toHaveProperty("target");
    for (const name of ["core", "full"] as const) {
      for (const key of ["profile", "models", "judges", "waivers", "runtime"])
        expect(merged.sections[name]).not.toHaveProperty(key);
    }
  });

  it("records the runtime and the waivers that allowed the save, and takes the anchor it is given per tier", () => {
    const runtime = { coreVersion: "1.2.3", lockfileDigest: "l" };
    const anchors = { [EvalTier.Core]: { "core-a": { usd: 7, tokens: 1, retryRate: 0 } } };

    const merged = mergedBaselineOf(reportOf(cases), EvalTier.Full, {
      surfaces: SURFACES,
      runtime,
      waivers: [waiver],
      anchors,
    });

    expect(merged.sections.core).toMatchObject({ runtime, waivers: [waiver] });
    expect(merged.sections.full).toMatchObject({ runtime, waivers: [waiver] });
    expect(merged.sections.core?.anchor).toEqual(anchors.core);
    expect(merged.sections.full?.anchor).not.toEqual(anchors.core);
  });

  it("lists a section's surfaces sorted by item, its own cases only", () => {
    const merged = mergedBaselineOf(reportOf(cases.slice(0, 1)), EvalTier.Core, {
      surfaces: {
        "judge:quotes": "j",
        "suite-policy:desk-eval-suite": "p",
        "case:desk-eval-suite/other": "o",
        "case:desk-eval-suite/core-a": "a",
      },
    });

    expect(Object.keys(merged.sections.core?.surfaces ?? {})).toEqual([
      "case:desk-eval-suite/core-a",
      "judge:quotes",
      "suite-policy:desk-eval-suite",
    ]);
  });

  it("leaves no `full` key at all in a core save that had no full section", () => {
    const merged = mergedBaselineOf(reportOf(cases.slice(0, 1)), EvalTier.Core, {
      surfaces: SURFACES,
    });

    expect(Object.keys(merged.sections)).toEqual(["core"]);
  });
});
