import type { EvalRunComparison, EvalRunReport, EvalSliceComparison } from "@agboss/core/eval";
import { compareText } from "../analysis/closure-text.js";
import { compareEvalRuns } from "@agboss/core/internal";
import { figuresOf, type BoundaryFigures } from "./diff-cli.js";
import { ProfileStatus } from "./matrix-budget.js";
import { ParetoStatus, paretoOf, type ParetoAxes } from "./matrix-pareto.js";

/** What `agboss eval matrix` reports (#1476): one row per profile, each candidate's suites against the base, the cohorts. */

/** What every matrix report says it is. */
export const EVAL_MATRIX_KIND = "agboss.eval-matrix";

/** The version of the report's shape. */
export const EVAL_MATRIX_SCHEMA_VERSION = 1;

/** One profile's runs, the suites in order. */
export interface MatrixProfileRun {
  readonly profile: string;
  readonly status: ProfileStatus;
  readonly reports: readonly EvalRunReport[];
}

/** One profile's row of the table. */
export interface MatrixProfileRow extends BoundaryFigures {
  readonly profile: string;
  readonly status: ProfileStatus;
  readonly suites: number;
  /** Cases whose pass@k / pass^k hold, of `cases`. */
  readonly passAtK: number;
  readonly passHatK: number;
  /** What the runs cost in USD, the judges' model calls included (the cap's own count). */
  readonly spentUsd: number;
  readonly pareto: ParetoStatus;
}

/** One suite of a candidate against the same suite of the base. */
export interface MatrixSuiteComparison {
  readonly profile: string;
  readonly suite: string;
  readonly comparison: EvalRunComparison;
}

/** One cohort of a candidate over every suite: the pass rate on both sides, the cases weighing each suite's share. */
export interface MatrixSlice {
  readonly profile: string;
  readonly cohort: string;
  readonly cases: number;
  readonly baseRate: number;
  readonly candidateRate: number;
  /** A suite's own tolerance was passed in this cohort. */
  readonly isRegressed: boolean;
}

/** The report of a matrix: the table, the suites against the base, the cohorts. */
export interface MatrixReport {
  readonly kind: typeof EVAL_MATRIX_KIND;
  readonly schemaVersion: typeof EVAL_MATRIX_SCHEMA_VERSION;
  readonly base: string;
  readonly suites: readonly string[];
  readonly profiles: readonly MatrixProfileRow[];
  readonly comparisons: readonly MatrixSuiteComparison[];
  readonly slices: readonly MatrixSlice[];
}

const sum = (values: readonly number[]): number => values.reduce((total, one) => total + one, 0);

/** The figures of a profile over every suite it ran: the reports' cases together. */
function figuresOfRun(run: MatrixProfileRun): BoundaryFigures {
  return figuresOf({ cases: run.reports.flatMap((one) => one.cases) });
}

const axesOf = (row: MatrixProfileRow): ParetoAxes => ({
  quality: row.cases === 0 ? 0 : row.passHatK / row.cases,
  usd: row.spentUsd,
  tokens: row.tokens,
  latencyP50Ms: row.latencyP50Ms,
});

/** One profile's row, its standing against the base left for the caller (`Base` or `Incomplete` here). */
function rowOf(run: MatrixProfileRun, pareto: ParetoStatus): MatrixProfileRow {
  const summaries = run.reports.map((one) => one.summary);
  return {
    ...figuresOfRun(run),
    profile: run.profile,
    status: run.status,
    suites: run.reports.length,
    passAtK: sum(summaries.map((one) => one.passAtK)),
    passHatK: sum(summaries.map((one) => one.passHatK)),
    spentUsd: sum(run.reports.map((one) => one.spend.totalUsd)),
    pareto,
  };
}

/** The suites of a candidate that the base ran too, compared: only when both profiles finished. */
function comparisonsOf(
  base: MatrixProfileRun,
  candidate: MatrixProfileRun,
): readonly MatrixSuiteComparison[] {
  if (base.status !== ProfileStatus.Complete || candidate.status !== ProfileStatus.Complete)
    return [];
  return candidate.reports.flatMap((report) => {
    const before = base.reports.find((one) => one.suite === report.suite);
    return before === undefined
      ? []
      : [
          {
            profile: candidate.profile,
            suite: report.suite,
            comparison: compareEvalRuns(before, report, `profile ${base.profile}`),
          },
        ];
  });
}

/** Each cohort over the suites of one candidate: the rates weighed by the cases they hold. */
function slicesOf(
  profile: string,
  comparisons: readonly MatrixSuiteComparison[],
): readonly MatrixSlice[] {
  const byCohort = new Map<string, EvalSliceComparison[]>();
  for (const one of comparisons)
    // Stryker disable next-line ArrayDeclaration: `compareEvalRuns` always sets `slices`; the field is optional only in a saved artifact
    for (const slice of one.comparison.slices ?? [])
      byCohort.set(slice.cohort, [...(byCohort.get(slice.cohort) ?? []), slice]);
  return [...byCohort.entries()]
    .sort(([a], [b]) => compareText(a, b))
    .map(([cohort, slices]) => {
      const cases = sum(slices.map((one) => one.cases));
      const rate = (pick: (one: EvalSliceComparison) => number): number =>
        sum(slices.map((one) => pick(one) * one.cases)) / cases;
      return {
        profile,
        cohort,
        cases,
        baseRate: rate((one) => one.baselineRate),
        candidateRate: rate((one) => one.candidateRate),
        isRegressed: slices.some((one) => one.isRegressed),
      };
    });
}

/** The report of a matrix: `runs[0]` is the base. */
export function matrixReportOf(runs: readonly MatrixProfileRun[]): MatrixReport {
  const [base, ...candidates] = runs;
  if (base === undefined) throw new Error("a matrix has a base profile");
  const baseRow = rowOf(
    base,
    base.status === ProfileStatus.Complete ? ParetoStatus.Base : ParetoStatus.Incomplete,
  );
  const candidateRows = candidates.map((run) => {
    const row = rowOf(run, ParetoStatus.Incomplete);
    const isCompared =
      base.status === ProfileStatus.Complete && run.status === ProfileStatus.Complete;
    return isCompared ? { ...row, pareto: paretoOf(axesOf(baseRow), axesOf(row)) } : row;
  });
  const comparisons = candidates.flatMap((run) => comparisonsOf(base, run));
  return {
    kind: EVAL_MATRIX_KIND,
    schemaVersion: EVAL_MATRIX_SCHEMA_VERSION,
    base: base.profile,
    suites: [...new Set(runs.flatMap((one) => one.reports.map((report) => report.suite)))].sort(),
    profiles: [baseRow, ...candidateRows],
    comparisons,
    slices: candidates.flatMap((run) =>
      slicesOf(
        run.profile,
        comparisons.filter((one) => one.profile === run.profile),
      ),
    ),
  };
}
