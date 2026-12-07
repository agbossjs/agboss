import { usd } from "../../units/index.js";
import { CheckStatus } from "../suite/checks.js";
import { judgedArtifactsOf, type JudgedArtifacts } from "../run/judged-snapshot.js";
import {
  caseReportOf,
  EvalCheckKind,
  summaryOf,
  type EvalCaseReport,
  type EvalCheckResult,
  type EvalRunReport,
  type EvalRunResult,
} from "../run/report.js";

/**
 * A run artifact scored again by the judges that changed, and by them alone (#871, decisions 96 and 107): every other check
 * of every run stays as it was measured, a changed judge's check is replaced by a verdict on what that judge was shown then
 * (`EvalRunResult.judged`) — no agent runs. All or nothing: a run of a changed judge that kept no `judged`, or a verdict
 * nobody could give, leaves no report, never half a rescore. Pure: where a verdict comes from (the replay cache, the judge's
 * model) is the caller's `JudgeRescorer`.
 */

/** Which verdict is asked for. */
export interface RescoreTarget {
  readonly caseName: string;
  readonly run: number;
  readonly judge: string;
}

/** The new verdict of a judge on what it was shown; `undefined` when none can be given (the caller says why elsewhere). */
export type JudgeRescorer = (
  target: RescoreTarget,
  artifacts: JudgedArtifacts,
) => Promise<EvalCheckResult | undefined>;

/** What a rescore came to. `report` only when every asked verdict was given. */
export interface RescoreOutcome {
  readonly report?: EvalRunReport;
  /** The verdicts replaced. */
  readonly rescored: number;
  /** Runs of a changed judge that kept no `judged`: the artifact cannot be rescored. */
  readonly withoutInputs: readonly RescoreTarget[];
  /** Verdicts the rescorer could not give. */
  readonly missing: readonly RescoreTarget[];
}

const isRescored = (check: EvalCheckResult, judges: ReadonlySet<string>): boolean =>
  check.kind === EvalCheckKind.Judge && judges.has(check.check);

/** The run with its changed judges' checks replaced; its judge spend is the sum of its judges' now. */
function withChecks(run: EvalRunResult, checks: readonly EvalCheckResult[]): EvalRunResult {
  const judgeUsd = usd(
    checks.reduce(
      (sum, check) => sum + (check.kind === EvalCheckKind.Judge ? (check.spentUsd ?? 0) : 0),
      0,
    ),
  );
  return {
    ...run,
    checks,
    passed: checks.every((check) => check.status === CheckStatus.Passed),
    judgeUsd,
    totalUsd: usd(run.executionUsd + judgeUsd),
  };
}

/** A case again from its rescored runs: its counts, pass@k and pass^k are the runs' now; what an attribution said of the old verdicts is dropped. */
function withRuns(found: EvalCaseReport, runs: readonly EvalRunResult[]): EvalCaseReport {
  const { attribution, ...kept } = found;
  const again = caseReportOf(
    {
      name: found.name,
      caseHash: found.caseHash,
      planned: found.planned,
      labels: {
        ...(found.tier === undefined ? {} : { tier: found.tier }),
        ...(found.cohorts === undefined ? {} : { cohorts: found.cohorts }),
        ...(found.isInvariant === undefined ? {} : { isInvariant: found.isInvariant }),
      },
    },
    runs,
    found.stopReason,
  );
  const isSame = again.passed === found.passed && again.failed === found.failed;
  return { ...kept, ...again, ...(isSame && attribution !== undefined ? { attribution } : {}) };
}

/** What the cases' runs spent: the candidate's executions, the judges, both. */
function spendOfCases(cases: readonly EvalCaseReport[]): EvalRunReport["spend"] {
  const results = cases.flatMap((found) => found.runResults);
  const sumOf = (pick: (result: EvalRunResult) => number) =>
    usd(results.reduce((sum, result) => sum + pick(result), 0));
  return {
    executionUsd: sumOf((result) => result.executionUsd),
    judgeUsd: sumOf((result) => result.judgeUsd),
    totalUsd: sumOf((result) => result.totalUsd),
  };
}

/** Scores the changed `judges` of `report` again, run by run in the report's order. */
export async function rescoreReport(
  report: EvalRunReport,
  judges: ReadonlySet<string>,
  rescorer: JudgeRescorer,
): Promise<RescoreOutcome> {
  const withoutInputs: RescoreTarget[] = [];
  const missing: RescoreTarget[] = [];
  const cases: EvalCaseReport[] = [];
  let rescored = 0;
  for (const found of report.cases) {
    const runs: EvalRunResult[] = [];
    for (const run of found.runResults) {
      const checks: EvalCheckResult[] = [];
      for (const check of run.checks) {
        if (!isRescored(check, judges)) {
          checks.push(check);
          continue;
        }
        const target = { caseName: found.name, run: run.run, judge: check.check };
        if (run.judged === undefined) {
          withoutInputs.push(target);
          continue;
        }
        const verdict = await rescorer(target, judgedArtifactsOf(run.judged));
        if (verdict === undefined) missing.push(target);
        else {
          checks.push(verdict);
          rescored += 1;
        }
      }
      runs.push(withChecks(run, checks));
    }
    cases.push(withRuns(found, runs));
  }
  if (withoutInputs.length > 0 || missing.length > 0) return { rescored, withoutInputs, missing };
  return {
    report: { ...report, cases, summary: summaryOf(cases), spend: spendOfCases(cases) },
    rescored,
    withoutInputs,
    missing,
  };
}
