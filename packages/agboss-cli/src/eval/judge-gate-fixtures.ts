import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { judgeFixturesPartOf, type Surface } from "@agboss/core/internal";
import { readJudgeFixtures, type JudgeFixture } from "@agboss/core/eval";
import { CliError } from "../cli/errors.js";
import { fixturesPartOf } from "./judge-gate-trust.js";

/** The held-out fixtures a judge is gated on, and the check that they are the signed ones (#871). */

/** A judge's fixtures file as read: its fixtures and the `fixtures` part of the surface for its text. */
export interface FixturesFile {
  readonly fixtures: readonly JudgeFixture[];
  readonly part: string | undefined;
}

/** The held-out fixtures of a judge: `judges/<judge>.fixtures.jsonl` beside the suite's file; none without the file. */
export function fixturesFileOf(suiteFile: string, judge: string): FixturesFile {
  const file = join(dirname(suiteFile), "judges", `${judge}.fixtures.jsonl`);
  if (!existsSync(file)) return { fixtures: [], part: undefined };
  const text = readFileSync(file, "utf8");
  const read = readJudgeFixtures(text);
  if (read.kind === "invalid")
    throw new CliError(
      "language",
      "eval.judge-fixtures-invalid",
      `${file} is not a fixtures file: line ${String(read.line)}: ${read.reason}`,
    );
  return { fixtures: read.fixtures, part: judgeFixturesPartOf(text) };
}

/**
 * The judges whose fixtures on disk are not the ones the ledger's surface covers: the same judge named
 * by suites with different fixtures files, or a file edited since it was signed. The gate must not run
 * on content no signature covers.
 */
export function unsignedFixtureJudges(
  suiteFile: string,
  judges: readonly string[],
  surfaces: ReadonlyMap<string, Surface>,
): readonly string[] {
  return judges.filter(
    (judge) =>
      fixturesFileOf(suiteFile, judge).part !== fixturesPartOf(surfaces.get(`judge:${judge}`)),
  );
}

/** Throws exit 8 when a judge's fixtures on disk are not the ones its signed surface covers. */
export function requireSignedFixtures(
  suiteFile: string,
  judges: readonly string[],
  surfaces: ReadonlyMap<string, Surface>,
): void {
  const unsigned = unsignedFixtureJudges(suiteFile, judges, surfaces);
  if (unsigned.length > 0)
    throw new CliError(
      "eval-blocked",
      "eval.judge-fixtures-unsigned",
      `judge ${unsigned.join(", ")}: the fixtures this suite reads are not the ones the judge's surface covers (another suite keeps other fixtures for it, or the file changed since it was signed) — nothing was gated`,
    );
}
