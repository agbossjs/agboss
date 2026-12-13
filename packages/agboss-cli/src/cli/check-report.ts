import type { StartExpectationStats } from "@agboss/core";
import {
  describedLimitsOf,
  referencedVariablesOf,
  worstCaseLimitsOf,
  notCountedLine,
  worstCaseReportLines,
  worstCaseRowsOf,
  assemblySnapshotHashOf,
  expectationOfStart,
  expectedReportLines,
  WorstCaseMeasure,
  type AssembledApplication,
  type ProcessVariable,
  type WorstCaseRow,
} from "@agboss/core/internal";

/**
 * The report of `agboss check` (#268 AC5) — the same rule as the start log (#261): only what the
 * decorators say, no project code is called (no `maxSpend()`). Per start the worst case of one call,
 * each number with how it is made up; the process variables its `defineEnv` references need, by name, marked `value` / `secret` and optional — never a value. It is the list for
 * `--set-env-vars` / `--set-secrets` at deploy; the names in a secret manager are not known here.
 */

/** One start's worst case as data. */
export interface StartReport {
  readonly start: string;
  readonly workflow: string;
  readonly rows: readonly WorstCaseRow[];
  /** What ran, beside the worst case (#1550); only with `--stats <path>`. */
  readonly expected?: StartExpectationStats;
  /** The printed lines of `expected`, with the `[stats.mixed-builds]` note when it is of another build. */
  readonly expectedLines?: readonly string[];
}

/** The process variables the application's components read, as data. */
export interface VariablesReport {
  readonly variables: readonly ProcessVariable[];
}

/** What `agboss check` reports besides its problems. */
export interface CheckReport {
  /** `job-scout-application 1.0.0, profiles base+prod`. */
  readonly title: string;
  readonly starts: readonly StartReport[];
  /** The process variables the `defineEnv` references of the application name; absent when none. */
  readonly environment?: VariablesReport;
  /** The report as printed. */
  readonly lines: readonly string[];
}

/** How a variable is needed: required, with a default, or optional (`env.optional`, #266 S90). */
const presenceLabel = (found: VariablesReport["variables"][number]): string => {
  if (found.optional) return ", optional";
  return found.required ? "" : ", has a default";
};

/** `the application needs 3 process variables:`, then one aligned line per variable. */
function variableLines(report: VariablesReport): readonly string[] {
  const { variables } = report;
  const count = variables.length;
  const width = Math.max(0, ...variables.map((found) => found.variable.length));
  return [
    `the application needs ${String(count)} process variable${count === 1 ? "" : "s"}:`,
    ...variables.map(
      (found) => `  ${found.variable.padEnd(width)}  ${found.use}${presenceLabel(found)}`,
    ),
  ];
}

/**
 * The check report of an assembled application: a pure function of it — no process variable is
 * read, so the report is the same on every machine (#1464); whether a variable is set is the project
 * gate's to say (`agboss gate check`).
 */
export function checkReportOf(
  assembled: AssembledApplication,
  stats?: readonly StartExpectationStats[],
): CheckReport {
  const title = `${assembled.name} ${assembled.version}${assembled.profiles.length === 0 ? "" : `, profiles ${assembled.profiles.join("+")}`}`;
  const cases = assembled.workflows.flatMap((workflow) => {
    const limits = describedLimitsOf(workflow, assembled.workflows);
    return limits.worstCases.map((worst) => ({ worst, limits: worstCaseLimitsOf(limits, worst) }));
  });
  const variables = referencedVariablesOf(assembled);
  const environment = variables.length === 0 ? undefined : { variables };
  const ownHash = stats === undefined ? undefined : assemblySnapshotHashOf(assembled);
  const expectedOf = (worst: { start: string; workflow: string }) =>
    stats === undefined ? undefined : expectationOfStart(stats, worst, ownHash);
  const totalOf = (rows: readonly WorstCaseRow[], measure: WorstCaseMeasure): number | undefined =>
    rows.find((row) => row.measure === measure)?.total;
  const expectedBlock = (worst: { start: string; workflow: string }, rows: readonly WorstCaseRow[]) => {
    const found = expectedOf(worst);
    if (found === undefined) return [];
    return [
      ...expectedReportLines(found.stats, {
        seconds: totalOf(rows, WorstCaseMeasure.Time),
        outputTokens: totalOf(rows, WorstCaseMeasure.Tokens),
      }, found.isCurrent),
      ...(found.isCurrent
        ? []
        : [
            `[stats.mixed-builds] these figures are of another build than this source (snapshot ${found.stats.snapshotHash ?? "unknown"}, not ${ownHash ?? "unknown"}): read them as a guide, not as this build's`,
          ]),
    ];
  };
  const lines = [
    title,
    ...cases.flatMap(({ worst, limits }) => [
      "",
      ...worstCaseReportLines(worst, limits),
      ...expectedBlock(worst, worstCaseRowsOf(worst, limits)),
    ]),
    ...(cases.length === 0 ? [] : ["", notCountedLine()]),
    ...(environment === undefined ? [] : ["", ...variableLines(environment)]),
  ];
  return {
    title,
    starts: cases.map(({ worst, limits }) => ({
      start: worst.start,
      workflow: worst.workflow,
      rows: worstCaseRowsOf(worst, limits),
      ...(expectedOf(worst) === undefined
        ? {}
        : {
            expected: expectedOf(worst)?.stats,
            expectedLines: expectedBlock(worst, worstCaseRowsOf(worst, limits)),
          }),
    })),
    ...(environment === undefined ? {} : { environment }),
    lines,
  };
}
