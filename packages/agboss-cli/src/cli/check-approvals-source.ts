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
  deferralOf,
  sourceDigestOf,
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

/**
 * An item `--pr` did not check against its source digest: its code is outside the declarative subset, so the protected gate holds
 * it after human review (Decision 125, ADR-0038). `eval.approved-source-left-subset` is the one a reviewer must see: an approval
 * signed over source that has changed and is now outside the subset.
 */
export interface DeferredItem {
  readonly itemId: string;
  readonly code: "eval.item-deferred" | "eval.approved-source-left-subset";
  readonly reason: string;
}

/** Whether a status is the digest saying the source changed: the one finding a deferral waives. */
const isSourceStale = (one: ItemStatus): boolean =>
  one.state === ItemState.Stale && one.why === "source-changed";

/**
 * The items of the project whose code is outside the subset, those whose approved source left it first. A suite whose cases are
 * not written out names the cases the ledger knows (`case:<suite>/*` when none).
 */
export function deferredItemsOf(
  digests: StaticDigests,
  statuses: readonly ItemStatus[],
): readonly DeferredItem[] {
  const left = statuses.flatMap((one) => {
    const reasons = deferralOf(digests, one.itemId);
    return isSourceStale(one) &&
      one.heads[0]?.entry.sourceDigest !== undefined &&
      reasons !== undefined
      ? [{ itemId: one.itemId, reasons }]
      : [];
  });
  const leftIds = new Set(left.map((one) => one.itemId));
  const leftSuites = new Set(left.map((one) => one.itemId.slice("case:".length).split("/")[0]));
  const first: DeferredItem[] = left.map((one) => ({
    itemId: one.itemId,
    code: "eval.approved-source-left-subset",
    reason: `the approved source changed and is now outside the declarative subset: ${one.reasons.join("; ")}`,
  }));
  const rest: DeferredItem[] = [...digests.deferred].flatMap(([key, reasons]) => {
    const suite = key.startsWith("suite-cases:") ? key.slice("suite-cases:".length) : undefined;
    if (leftIds.has(key) || leftSuites.has(suite)) return [];
    return [
      {
        itemId: suite === undefined ? key : `case:${suite}/*`,
        code: "eval.item-deferred" as const,
        reason: reasons.join("; "),
      },
    ];
  });
  return [...first, ...rest];
}

/** The reason the analysis could not vouch for something, as the gate's problem (exit 7). */
export const incompleteProblemsOf = (problems: readonly SourceProblem[]): readonly CheckProblem[] =>
  problems.map((one) => ({
    file: one.file,
    code: "eval.source-digest-incomplete",
    message: `${one.message}: the source of its items cannot be read as data, so no approval of them can be checked without running the pull request's code`,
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
    if (digests.items.has(itemId)) continue;
    const sourceDigest = sourceDigestOf(digests, itemId);
    if (sourceDigest !== undefined) items.push({ itemId, sourceDigest });
  }
  return items;
}

/** The state of every case, suite policy and judge, held to its source digest alone; a fork is told by `forkFindingsOf`. */
export function sourceStatusesOf(
  digests: StaticDigests,
  ledger: VerifiedLedger,
): readonly ItemStatus[] {
  // Stryker disable next-line StringLiteral: equivalent: the core holds an item to both hashes only for "both"; any other text compares the source digest alone
  return deriveStates(ledger, currentSourcesOf(digests, ledger), { compare: "source" }).filter(
    (one) => isSourcedItem(one.itemId) && one.state !== ItemState.Forked,
  );
}

/**
 * What deferral waives, and nothing else: an item whose code is outside the subset is not held to a changed source digest (the
 * digest does not vouch for what it does; the protected gate does). Unsigned, orphaned, forked, signature and revoked findings stand.
 */
export const withoutWaivedOf = (
  digests: StaticDigests,
  statuses: readonly ItemStatus[],
): readonly ItemStatus[] =>
  statuses.filter((one) => !(isSourceStale(one) && deferralOf(digests, one.itemId) !== undefined));

/** The digests of the pull request's own suites, read as data from the application's own project. */
export const digestsOfApplication = (applicationFile: string, cwd: string): StaticDigests =>
  staticDigestsOf({ root: projectRootOf(applicationFile, cwd), applicationFile });
