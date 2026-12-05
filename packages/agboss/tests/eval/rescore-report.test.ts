/**
 * #871 (decisions 96, 107): a run artifact scored again by the judges that changed, and by them alone — every other check
 * stays as measured, the cases and the summary follow the new verdicts, and a rescore is all or nothing.
 */
import { describe, expect, it } from "vitest";
import {
  CheckStatus,
  EVAL_RUN_KIND,
  EVAL_RUN_SCHEMA_VERSION,
  EvalCascade,
  EvalCheckKind,
  EvalRunMode,
  type EvalCheckResult,
  type EvalRunReport,
  type EvalRunResult,
} from "../../src/eval/index.js";
import type { EvalJudgedSnapshot } from "../../src/eval/run/judged-snapshot.js";
import { caseReportOf, summaryOf } from "../../src/eval/run/report.js";
import {
  rescoreReport,
  type JudgeRescorer,
  type RescoreTarget,
} from "../../src/eval/rescore/rescore-report.js";
import { usd } from "../../src/units/index.js";

const CHANGED = "answer-grounded-judge";
const SAME = "refund-recorded-judge";

const snapshot: EvalJudgedSnapshot = {
  task: 'start desk-workflow-start: {"text":"Refund"}',
  finish: "desk-workflow-finish",
  output: { text: "Refunded." },
  toolCalls: [],
  retrievals: [],
  history: [],
};

const check = (name: string, status: CheckStatus, spentUsd?: number): EvalCheckResult => ({
  check: name,
  kind: EvalCheckKind.Judge,
  status,
  ...(status === CheckStatus.Failed ? { reason: "no" } : {}),
  ...(spentUsd === undefined ? {} : { spentUsd: usd(spentUsd), spentTokens: 10 }),
});

const runOf = (
  run: number,
  verdict: CheckStatus,
  over: Partial<EvalRunResult> = {},
  hasJudged = true,
): EvalRunResult => ({
  run,
  threadId: `t${String(run)}`,
  passed: verdict === CheckStatus.Passed,
  checks: [
    { check: "trajectory", kind: EvalCheckKind.Tools, status: CheckStatus.Passed },
    check(SAME, CheckStatus.Passed, 0.1),
    check(CHANGED, verdict, 0.2),
  ],
  executionUsd: usd(1),
  judgeUsd: usd(0.3),
  totalUsd: usd(1.3),
  ...(hasJudged ? { judged: snapshot } : {}),
  ...over,
});

const reportOf = (...runs: EvalRunResult[]): EvalRunReport => {
  const cases = [
    caseReportOf(
      { name: "refund", caseHash: "h", planned: runs.length, labels: { isInvariant: true } },
      runs,
    ),
  ];
  return {
    kind: EVAL_RUN_KIND,
    schemaVersion: EVAL_RUN_SCHEMA_VERSION,
    suite: "desk-eval-suite",
    application: { name: "desk", version: "1.0.0" },
    workflow: { name: "desk-workflow", version: "1.0.0" },
    configHash: "c",
    start: "desk-workflow-start",
    runs: runs.length,
    mode: EvalRunMode.StabilityMeasurement,
    cascade: EvalCascade.RunAll,
    startedAt: new Date("2026-01-01T00:00:00Z"),
    endedAt: new Date("2026-01-01T00:01:00Z"),
    cases,
    summary: summaryOf(cases),
    spend: {
      executionUsd: usd(runs.length),
      judgeUsd: usd(0.3 * runs.length),
      totalUsd: usd(1.3 * runs.length),
    },
  };
};

const passing: JudgeRescorer = () => Promise.resolve(check(CHANGED, CheckStatus.Passed, 0.5));

describe("rescoreReport", () => {
  it("replaces a changed judge's checks and nothing else; the run, the case and the summary follow", async () => {
    const report = reportOf(runOf(1, CheckStatus.Failed), runOf(2, CheckStatus.Failed));
    const asked: RescoreTarget[] = [];

    const done = await rescoreReport(report, new Set([CHANGED]), (target) => {
      asked.push(target);
      return passing(target, snapshotArtifacts);
    });

    expect(asked).toEqual([
      { caseName: "refund", run: 1, judge: CHANGED },
      { caseName: "refund", run: 2, judge: CHANGED },
    ]);
    expect(done).toMatchObject({ rescored: 2, withoutInputs: [], missing: [] });
    const [found] = done.report?.cases ?? [];
    expect(found).toMatchObject({
      passed: 2,
      failed: 0,
      passAtK: true,
      passHatK: true,
      isInvariant: true,
    });
    expect(found?.runResults[0]?.checks.map((one) => [one.check, one.status])).toEqual([
      ["trajectory", CheckStatus.Passed],
      [SAME, CheckStatus.Passed],
      [CHANGED, CheckStatus.Passed],
    ]);
    expect(found?.runResults[0]).toMatchObject({ passed: true });
    expect(report.cases[0]?.passed).toBe(0);
  });

  it("the run's judge spend is its judges' now, and the report's totals and summary follow", async () => {
    const report = reportOf(runOf(1, CheckStatus.Failed), runOf(2, CheckStatus.Failed));

    const done = await rescoreReport(report, new Set([CHANGED]), passing);

    expect(Number(done.report?.cases[0]?.runResults[0]?.judgeUsd)).toBeCloseTo(0.6);
    expect(Number(done.report?.cases[0]?.runResults[0]?.totalUsd)).toBeCloseTo(1.6);
    expect(done.report?.summary).toMatchObject({ passAtK: 1, passHatK: 1 });
    expect(Number(done.report?.spend.totalUsd)).toBeCloseTo(3.2);
  });

  it("a judge that now fails what it passed fails the run and the case", async () => {
    const report = reportOf(runOf(1, CheckStatus.Passed), runOf(2, CheckStatus.Passed));

    const done = await rescoreReport(report, new Set([CHANGED]), () =>
      Promise.resolve(check(CHANGED, CheckStatus.Failed)),
    );

    expect(done.report?.cases[0]).toMatchObject({
      passed: 0,
      failed: 2,
      passHatK: false,
      passAtK: false,
    });
    expect(Number(done.report?.cases[0]?.runResults[0]?.judgeUsd)).toBeCloseTo(0.1);
  });

  it("an unchanged judge is never asked, and a report with no changed judge is itself", async () => {
    const report = reportOf(runOf(1, CheckStatus.Passed));
    const asked: string[] = [];

    const done = await rescoreReport(report, new Set(["other-judge"]), (target) => {
      asked.push(target.judge);
      return Promise.resolve(undefined);
    });

    expect(asked).toEqual([]);
    expect(done).toMatchObject({ rescored: 0 });
    expect(done.report?.cases[0]?.runResults[0]?.checks).toEqual(
      report.cases[0]?.runResults[0]?.checks,
    );
  });

  it("is all or nothing: a run that kept no inputs, or a verdict nobody could give, leaves no report", async () => {
    const report = reportOf(runOf(1, CheckStatus.Failed), runOf(2, CheckStatus.Failed, {}, false));

    const none = await rescoreReport(report, new Set([CHANGED]), passing);
    expect(none.report).toBeUndefined();
    expect(none.withoutInputs).toEqual([{ caseName: "refund", run: 2, judge: CHANGED }]);

    const missing = await rescoreReport(
      reportOf(runOf(1, CheckStatus.Failed)),
      new Set([CHANGED]),
      () => Promise.resolve(undefined),
    );
    expect(missing.report).toBeUndefined();
    expect(missing).toMatchObject({
      rescored: 0,
      missing: [{ caseName: "refund", run: 1, judge: CHANGED }],
    });
  });

  it("hands the judge exactly what it was shown", async () => {
    let seen: unknown;
    await rescoreReport(
      reportOf(runOf(1, CheckStatus.Failed)),
      new Set([CHANGED]),
      (_target, artifacts) => {
        seen = artifacts;
        return passing(_target, artifacts);
      },
    );

    expect(seen).toMatchObject({
      task: snapshot.task,
      output: snapshot.output,
      toolCalls: [],
      retrievals: [],
      history: [],
      finish: { name: "desk-workflow-finish" },
    });
  });
});

const snapshotArtifacts = {
  finish: undefined,
  output: undefined,
  task: "",
  toolCalls: [],
  retrievals: [],
  history: [],
};
