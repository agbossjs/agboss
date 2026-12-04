import {
  deriveStates,
  headsOf,
  ItemState,
  type CurrentItem,
  type ItemStatus,
  type VerifiedLedger,
} from "@agboss/core/internal";
import { projectRootOf } from "../eval/project-root.js";
import {
  staticDigestsOf,
  type SourceProblem,
  type StaticDigests,
} from "../eval/source-digest/static-digests.js";
import type { CheckProblem } from "./check-problems.js";

/**
 * The approvals of cases, suites and judges as data (#1467, ADR-0038, decision 117): under `gate check --pr` the pull request's
 * TypeScript is read as text and its data files as bytes — nothing is imported or run — and each item's static source digest is
 * held to the one its active approval signed. The surface hash needs the loaded suites and is the part a later stage holds.
 */

const SOURCED_PREFIXES = ["case:", "suite-policy:", "judge:"];

/** Whether an item of the ledger is one a source digest is signed for. */
export const isSourcedItem = (itemId: string): boolean =>
  SOURCED_PREFIXES.some((prefix) => itemId.startsWith(prefix));

/** The reason the analysis could not vouch for something, as the gate's problem (exit 7). */
export const incompleteProblemsOf = (problems: readonly SourceProblem[]): readonly CheckProblem[] =>
  problems.map((one) => ({
    file: one.file,
    code: "eval.source-digest-incomplete",
    message: `${one.message}: the source of its items cannot be digested statically, so no approval of them can be checked without running the pull request's code`,
  }));

/**
 * What the project is now, as far as it is written out: each item with a statically known id, and — for a suite whose cases are
 * not written out — each case the ledger names, with the suite's digest (a case the ledger does not name is a draft only a
 * stage that loads the suites can find).
 */
export function currentSourcesOf(
  digests: StaticDigests,
  ledger: VerifiedLedger,
): readonly CurrentItem[] {
  const items: CurrentItem[] = [...digests.items].map(([itemId, sourceDigest]) => ({
    itemId,
    sourceDigest,
  }));
  for (const itemId of headsOf(ledger.records).keys()) {
    if (digests.items.has(itemId) || !itemId.startsWith("case:")) continue;
    const [suite] = itemId.slice("case:".length).split("/");
    const sourceDigest = suite === undefined ? undefined : digests.dynamicSuites.get(suite);
    if (sourceDigest !== undefined) items.push({ itemId, sourceDigest });
  }
  return items;
}

/** The state of every case, suite policy and judge, held to its source digest alone; a fork is told by `forkFindingsOf`. */
export function sourceStatusesOf(
  digests: StaticDigests,
  ledger: VerifiedLedger,
): readonly ItemStatus[] {
  return deriveStates(ledger, currentSourcesOf(digests, ledger), { compare: "source" }).filter(
    (one) => isSourcedItem(one.itemId) && one.state !== ItemState.Forked,
  );
}

/** The digests of the pull request's own suites, read as data from the application's own project. */
export const digestsOfApplication = (applicationFile: string, cwd: string): StaticDigests =>
  staticDigestsOf({ root: projectRootOf(applicationFile, cwd), applicationFile });
