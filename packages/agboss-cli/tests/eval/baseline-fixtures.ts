import { EvalCascade, EvalRunMode, EvalTier, type EvalCaseMetrics } from "@agboss/core/eval";
import { usd } from "@agboss/core/units";
import {
  anchorOf,
  EVAL_BASELINE_KIND,
  EVAL_BASELINE_SCHEMA_VERSION,
  type CompactBaselineCase,
  type CompactBaselineSection,
  type CompactEvalBaseline,
} from "../../src/eval/baseline-compact.js";

/** Compact baselines built by hand, for the tests of what a save may change (#864). */

export const metricsOf = (over: Partial<EvalCaseMetrics> = {}): EvalCaseMetrics => ({
  usd: 1,
  tokens: 100,
  latencyMs: 1000,
  retryRate: 0,
  ...over,
});

export const caseOf = (
  caseId: string,
  over: Partial<CompactBaselineCase> = {},
): CompactBaselineCase => ({
  caseId,
  caseHash: `hash-${caseId}`,
  tier: EvalTier.Core,
  cohorts: ["*"],
  planned: 2,
  executed: 2,
  passed: 2,
  failed: 0,
  skipped: 0,
  passAtK: true,
  passHatK: true,
  flaky: false,
  avgSpendUsd: 1,
  metrics: metricsOf(),
  verdictSummary: "2/2 passed",
  ...over,
});

export const sectionOf = (
  cases: readonly CompactBaselineCase[],
  over: Partial<CompactBaselineSection> = {},
): CompactBaselineSection => ({
  surfaces: { "suite-policy:desk-eval-suite": "policy-1", "judge:quotes": "judge-1" },
  workflow: { name: "desk-workflow", version: "1.0.0" },
  start: "desk-workflow-start",
  configHash: "config-1",
  runs: 2,
  mode: EvalRunMode.StabilityMeasurement,
  cascade: EvalCascade.StopAtFirstFailure,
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
  spend: { executionUsd: usd(1), judgeUsd: usd(0), totalUsd: usd(1) },
  anchor: anchorOf(cases),
  cases,
  ...over,
});

export const baselineOf = (sections: CompactEvalBaseline["sections"]): CompactEvalBaseline => ({
  kind: EVAL_BASELINE_KIND,
  schemaVersion: EVAL_BASELINE_SCHEMA_VERSION,
  suite: "desk-eval-suite",
  application: "desk-application",
  sections,
});
