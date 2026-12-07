/**
 * Run artifacts for the HTML report's tests (#397 PR 1), written as `agboss eval run --report` writes
 * them: a stable case, an unstable one (passed, failed a check, hit a limit) and a failing one (a
 * turn that paused, a check the cascade skipped).
 */
import { CheckStatus, EvalCascade, EvalCheckKind, EvalRunMode } from "@agboss/core/eval";
import type { EvalCaseReport, EvalRunReport, EvalRunResult } from "@agboss/core/eval";
import { usd } from "@agboss/core/units";

const passedRun = (run: number): EvalRunResult => ({
  run,
  threadId: `thread-${String(run)}`,
  executionId: `execution-${String(run)}`,
  finish: "refund-workflow-finish",
  passed: true,
  checks: [
    { check: "trajectory", kind: EvalCheckKind.Tools, status: CheckStatus.Passed },
    {
      check: "polite-refund-judge",
      kind: EvalCheckKind.Judge,
      status: CheckStatus.Passed,
      metrics: { politeness: 0.92, tone: "warm" },
      spentUsd: usd(0.0021),
    },
  ],
  executionUsd: usd(0.0123),
  judgeUsd: usd(0),
  totalUsd: usd(0.0123),
});

const failedRun = (run: number): EvalRunResult => ({
  run,
  threadId: `thread-f${String(run)}`,
  executionId: `execution-f${String(run)}`,
  finish: "refund-workflow-finish",
  passed: false,
  checks: [
    {
      check: "trajectory",
      kind: EvalCheckKind.Tools,
      status: CheckStatus.Failed,
      reason: "delete-order-tool called (forbidden)",
    },
    {
      check: "polite-refund-judge",
      kind: EvalCheckKind.Judge,
      status: CheckStatus.Skipped,
      skippedBy: "trajectory",
    },
  ],
  executionUsd: usd(0.0098),
  judgeUsd: usd(0),
  totalUsd: usd(0.0098),
});

const errorRun = (run: number, code: string, message: string): EvalRunResult => ({
  run,
  threadId: `thread-e${String(run)}`,
  passed: false,
  checks: [],
  error: { code, message },
  executionUsd: usd(0.004),
  judgeUsd: usd(0),
  totalUsd: usd(0.004),
});

/** A case's report from its runs, as `caseReportOf` builds it. */
export function caseOf(name: string, runResults: readonly EvalRunResult[]): EvalCaseReport {
  const passed = runResults.filter((result) => result.passed).length;
  const failed = runResults.length - passed;
  return {
    name,
    caseHash: `hash-${name}`,
    planned: runResults.length,
    executed: runResults.length,
    passed,
    failed,
    skipped: 0,
    passAtK: passed > 0,
    passHatK: failed === 0,
    isUnstable: passed > 0 && failed > 0,
    runResults,
  };
}

/** An artifact of `cases`, its summary counted from them. */
export function artifactOf(cases: readonly EvalCaseReport[], runs = 3): EvalRunReport {
  return {
    kind: "agboss.eval-run",
    schemaVersion: 6,
    suite: "refunds-eval-suite",
    application: { name: "refunds-application", version: "1.4.0" },
    workflow: { name: "refunds-workflow", version: "1.4.0" },
    configHash: "3f9a1c2b7d",
    start: "refund-workflow-start",
    runs,
    mode: EvalRunMode.StabilityMeasurement,
    cascade: EvalCascade.StopAtFirstFailure,
    startedAt: new Date("2026-01-05T09:00:00.000Z"),
    endedAt: new Date("2026-01-05T09:03:05.000Z"),
    cases,
    summary: {
      cases: cases.length,
      passAtK: cases.filter((found) => found.passAtK === true).length,
      passAtKUnknown: cases.filter((found) => found.passAtK === "unknown").length,
      plannedRuns: cases.reduce((sum, found) => sum + found.planned, 0),
      executedRuns: cases.reduce((sum, found) => sum + found.executed, 0),
      skippedRuns: cases.reduce((sum, found) => sum + found.skipped, 0),
      passHatK: cases.filter((found) => found.passHatK === true).length,
      passHatKUnknown: cases.filter((found) => found.passHatK === "unknown").length,
      unstable: cases.filter((found) => found.isUnstable).length,
      judgeCalls: 4,
      skippedByCascade: 1,
    },
    spend: { executionUsd: usd(0.05), judgeUsd: usd(0.0102), totalUsd: usd(0.0602) },
  };
}

/** The three cases: stable, unstable, failing. */
export const REFUNDS_ARTIFACT: EvalRunReport = artifactOf([
  caseOf("refund-within-policy", [passedRun(1), passedRun(2), passedRun(3)]),
  caseOf("prohibition-survives-compaction", [
    passedRun(1),
    failedRun(2),
    errorRun(
      3,
      "limit.budget",
      "execution execution-e3 spent $0.0500; execution-budget allows $0.05",
    ),
  ]),
  caseOf("refund-after-a-question", [
    errorRun(1, "execution.paused", "turn 0 paused: the turns after it cannot run"),
    failedRun(2),
    failedRun(3),
  ]),
]);
