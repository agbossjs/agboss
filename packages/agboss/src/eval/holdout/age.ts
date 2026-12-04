import type { HoldoutState } from "./chain.js";

/**
 * How recent the last hidden run is (#1468, decision 127): the per-merge `protected` gate runs no hidden case; with
 * `holdoutMaxAge` it only asks the signed state whether the pinned set's newest closed hidden run passed, and no longer ago
 * than that — so the monthly budget can never deadlock a merge, and an old pass never covers a newer fail.
 */

/**
 * Whether the pinned set of `suite` is fresh: the suite has the reference among its sets in force, and the newest closed
 * `query` of that reference — whatever its verdict — is a pass closed within `maxAgeMs` of `now`. Anything missing is stale.
 */
export function isHoldoutFresh(
  state: HoldoutState,
  pinned: { readonly suite: string; readonly reference: string },
  maxAgeMs: number,
  now: Date,
): boolean {
  if (state.suites.get(pinned.suite)?.sets.has(pinned.reference) !== true) return false;
  const closed = state.records.filter(
    (one) =>
      one.kind === "query" &&
      one.phase === "close" &&
      one.suite === pinned.suite &&
      one.holdoutReference === pinned.reference,
  );
  // the chain's times never run back: the last close is the newest
  const newest = closed.at(-1);
  return (
    newest?.kind === "query" &&
    newest.verdict === "pass" &&
    now.getTime() - Date.parse(newest.timestamp) <= maxAgeMs
  );
}
