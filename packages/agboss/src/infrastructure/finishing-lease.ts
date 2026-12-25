import type { FinishingLease, TurnTree } from "../turns/index.js";

/**
 * Whether the tree's lease row (`stored`) is another's than the finishing holder's `lease` (#1850): another token, or its
 * token under another instance. Not without a row, and not for a finish that names no lease.
 */
export function isLeaseOfAnother(
  stored: FinishingLease | undefined,
  lease: FinishingLease | undefined,
): boolean {
  if (stored === undefined || lease === undefined) return false;
  if (stored.token !== lease.token) return true;
  return lease.holderInstanceId !== undefined && stored.holderInstanceId !== lease.holderInstanceId;
}

/** What the records ask of the lease store's backend inside a write that ends a tree (#1341b, #1850). */
export interface TreeEndGuard {
  /** Whether a finish is refused: a stop or cancel mark, or the lease is another's than `lease`. */
  readonly isInterrupted: (tree: TurnTree, lease?: FinishingLease) => boolean;
  /** Whether the tree's lease is another's than `lease`. */
  readonly isLeaseLost: (tree: TurnTree, lease?: FinishingLease) => boolean;
}

/** A Turn store with no lease row beside it: no tree's mark or lease is visible to its writes. */
export const NO_GUARD: TreeEndGuard = { isInterrupted: () => false, isLeaseLost: () => false };
