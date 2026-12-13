import type { StartExpectationStats } from "@agboss/core";
import {
  expectationOfStart,
  expectedReportLines,
  WorstCaseMeasure,
  type WorstCaseRow,
} from "@agboss/core/internal";

/** What `check --stats` and `describe --stats` print under a start's worst case (#1550). */

/** One start's expected figures with their printed lines. */
export interface StartExpectation {
  readonly stats: StartExpectationStats;
  readonly lines: readonly string[];
}

const totalOf = (rows: readonly WorstCaseRow[], measure: WorstCaseMeasure): number | undefined =>
  rows.find((row) => row.measure === measure)?.total;

/**
 * The expected figures of `start` out of a stats file, and the lines that go under its worst case — with
 * the `[stats.mixed-builds]` note when they are of another build than this source's `ownHash`.
 */
export function startExpectationOf(
  start: { readonly start: string; readonly workflow: string },
  rows: readonly WorstCaseRow[],
  file: { readonly stats: readonly StartExpectationStats[]; readonly ownHash: string },
): StartExpectation | undefined {
  const found = expectationOfStart(file.stats, start, file.ownHash);
  if (found === undefined) return undefined;
  const totals = {
    seconds: totalOf(rows, WorstCaseMeasure.Time),
    outputTokens: totalOf(rows, WorstCaseMeasure.Tokens),
  };
  return {
    stats: found.stats,
    lines: [
      ...expectedReportLines(found.stats, totals, found.isCurrent),
      ...(found.isCurrent
        ? []
        : [
            `[stats.mixed-builds] these figures are of another build than this source (snapshot ${found.stats.snapshotHash ?? "unknown"}, not ${file.ownHash}): read them as a guide, not as this build's`,
          ]),
    ],
  };
}
