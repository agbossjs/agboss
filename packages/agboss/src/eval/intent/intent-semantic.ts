import { diffParts } from "../../trust/surface.js";

/**
 * Which changes of a protected item change what is right (#1449, decisions 27 and 40): a semantic change is signed
 * under an approved intent change; everything else (a migrated input, a recalibrated judge, a refreshed cassette, a
 * node rename, a `core` to `full` demotion, a new case) is signed with a reason and no intent change. The line is
 * drawn by the NAME of the part that moved, read from the signed parts, never from what a signer says the change
 * was: a case rewritten under the label `structural` is still a semantic change, and the gate finds it.
 */

/** The parts of a case's surface that say what is right, what is checked and who is in it. */
const CASE_SEMANTIC: ReadonlySet<string> = new Set([
  "expected",
  "expectedStatus",
  "expectedError",
  "tools",
  "turnTools",
  "pauses",
  "retrieval",
  "judges",
  "variants",
  "tags",
  "cohorts",
  "isInvariant",
  "security",
]);

/** The parts of a suite's policy that set the bar: its runs, budgets, thresholds and checks (tightening is told from loosening by a person, not by a digest). */
const SUITE_SEMANTIC: ReadonlySet<string> = new Set([
  "runs",
  "pareto",
  "toolEvalMode",
  "slices",
  "sliceTolerance",
  "driftMinSamples",
  "ratchetNoiseFloor",
  "maxCostDelta",
  "maxTokenDelta",
  "maxLatencyDelta",
  "maxRetryRate",
  "judges",
  "tools",
  "cascade",
]);

const SEMANTIC: Readonly<Record<string, ReadonlySet<string>>> = {
  case: CASE_SEMANTIC,
  "suite-policy": SUITE_SEMANTIC,
};

/** The item kinds whose rewrite or retirement can need an intent change. */
export const isIntentGuarded = (itemKind: string): boolean => itemKind in SEMANTIC;

/**
 * The semantic parts that moved between two states of an item; `undefined` when either state does not record its
 * parts (a record signed without them cannot be told from a semantic change, so it is one).
 */
export function semanticMovesOf(
  itemKind: string,
  before: Readonly<Record<string, string>> | undefined,
  after: Readonly<Record<string, string>> | undefined,
): readonly string[] | undefined {
  if (before === undefined || after === undefined) return undefined;
  const semantic = SEMANTIC[itemKind];
  if (semantic === undefined) return [];
  const diff = diffParts(before, after);
  return [...diff.changed, ...diff.added, ...diff.removed]
    .filter((name) => semantic.has(name))
    .sort();
}
