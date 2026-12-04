import type { HoldoutState } from "./chain.js";

/**
 * How recent the last hidden run is (#1468, decision 127): the per-merge `protected` gate runs no hidden case; with
 * `holdoutMaxAge` it only asks the signed state whether the pinned set's newest closed hidden run passed, and no longer ago
 * than that — so the monthly budget can never deadlock a merge, and an old pass never covers a newer fail.
 */

/**
 * Whether the pinned set of `suite` is fresh: the suite has the reference among its sets in force, and the newest closed
 * run of that reference — whatever its verdict — is a pass closed within `maxAgeMs` of `now`. Anything missing is stale.
 */
export function isHoldoutFresh(
  state: HoldoutState,
  pinned: { readonly suite: string; readonly reference: string },
  maxAgeMs: number,
  now: Date,
): boolean {
  const suite = state.suites.get(pinned.suite);
  if (!suite?.sets.has(pinned.reference)) return false;
  // the chain's times never run back: the last close of the set is the newest
  const newest = suite.runs.filter((run) => run.reference === pinned.reference).at(-1);
  return newest?.verdict === "pass" && now.getTime() - newest.at <= maxAgeMs;
}
