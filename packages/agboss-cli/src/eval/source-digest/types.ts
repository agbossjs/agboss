import type { SourceComponent } from "../../analysis/components.js";
import type { SourceProject } from "../../analysis/source-project.js";
import type { Opaque } from "./opaque.js";

/**
 * The static source digest of the cases, suites and judges of a project (#1467, ADR-0038): the second hash a signature of those
 * items binds. It is computed from the project's TypeScript text and its data files alone — nothing is imported, required or run —
 * so the gate of a pull request can hold an approval to it with none of the pull request's code executed.
 */

/** A reason the analyzer cannot vouch for a digest: the gate treats it as a failure, never as "no change". */
export interface SourceProblem {
  /** The project path of the file, or the project root `.` for a whole-project reason. */
  readonly file: string;
  readonly message: string;
}

/** What the static analysis found. */
export interface StaticDigests {
  /** The digest of every item whose id is known statically: a suite's policy, each inline case, each judge. */
  readonly items: ReadonlyMap<string, string>;
  /** The digest every case of a suite shares, by the suite's name: a suite whose cases are not literal in the source (they are computed, spread, or read from a dataset). */
  readonly dynamicSuites: ReadonlyMap<string, string>;
  /**
   * The items whose code is outside the declarative subset (Decision 125), by item id — a suite whose cases are not written out by
   * `suite-cases:<name>` — each with why. Their digests are in `items` all the same (the protected gate holds them to it); under
   * `--pr` they are deferred, not checked.
   */
  readonly deferred: ReadonlyMap<string, readonly string[]>;
  /** What the analyzer could not vouch for at all (an integrity problem, never a deferral); a digest of an item it touches is left out. */
  readonly problems: readonly SourceProblem[];
}

/** The name of the suite a case id (`case:<suite>/<case>`) belongs to; none for any other id. */
const suiteOf = (itemId: string): string | undefined => /^case:([^/]*)/.exec(itemId)?.[1];

/** Why an item is deferred under `--pr`: its own reasons, or its suite's where the suite's cases are not enumerated. */
export function deferralOf(
  digests: Pick<StaticDigests, "deferred">,
  itemId: string,
): readonly string[] | undefined {
  const own = digests.deferred.get(itemId);
  const suite = suiteOf(itemId);
  return own !== undefined || suite === undefined
    ? own
    : digests.deferred.get(`suite-cases:${suite}`);
}

/** The source digest of an item: its own, or its suite's where the suite's cases are not enumerated in the source. */
export function sourceDigestOf(digests: StaticDigests, itemId: string): string | undefined {
  const own = digests.items.get(itemId);
  const suite = suiteOf(itemId);
  return own !== undefined || suite === undefined ? own : digests.dynamicSuites.get(suite);
}

/** The state of one analysis run. */
export interface Run {
  readonly project: SourceProject;
  /** The real path of the project's root: no data file may lie outside it. */
  readonly realRoot: string;
  readonly problems: SourceProblem[];
  readonly items: Map<string, string>;
  readonly dynamicSuites: Map<string, string>;
  readonly deferred: Map<string, readonly string[]>;
  /** Every component class of the project, found once. */
  readonly components: readonly SourceComponent[];
  readonly opaque: Opaque;
  /** The project files the digests read: their syntax is checked. */
  readonly files: Set<string>;
  /** The folder of each suite file that names a judge, by the judge's marker: where its fixtures are looked for. */
  readonly judgeDirs: Map<string, Set<string>>;
}

/** What deferring an item needs of a run. */
export type DeferRun = Pick<Run, "deferred">;

/** What noting a problem needs of a run. */
export type ProblemRun = Pick<Run, "problems">;

/** What reading a data file needs of a run: where the project lies, and where a problem is noted. */
export type DataRun = ProblemRun &
  Pick<Run, "realRoot"> & { readonly project: Pick<SourceProject, "root"> };

/**
 * What a project may be before it is read: bounds that no real project meets, so that a pull request cannot make the gate
 * grind. Plain numbers, so that a test can lower them.
 */
export const LIMITS = { suiteFiles: 500, closureFiles: 3000, cases: 5000 };

/** Notes a problem once: a helper many cases read says the same thing to each of them. */
export const problemOf = (run: ProblemRun, file: string, message: string): void => {
  if (!run.problems.some((one) => one.file === file && one.message === message))
    run.problems.push({ file, message });
};

/** Defers an item: its code is outside the declarative subset for the reasons given (none: it is not). */
export const deferOf = (run: DeferRun, itemId: string, reasons: readonly string[]): void => {
  if (reasons.length > 0)
    run.deferred.set(itemId, [...(run.deferred.get(itemId) ?? []), ...reasons]);
};
