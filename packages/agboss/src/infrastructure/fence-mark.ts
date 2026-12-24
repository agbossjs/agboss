import { EXECUTION_LEASE } from "../app/lease-fence.js";

/**
 * The mark a collection of fence rows sets on a tree while it asks the stores (#1689): the store's time it was set, in ms — but
 * always greater than any mark the tree had before, so no two sweeps ever share one, not even at one moment or on a clock that
 * stands still. A mark that is lifted therefore leaves its value behind, as a negative number: a tree is being or was collected
 * only while its value is `COLLECTED` or above.
 *
 * The time is what ends a mark: a sweep that died cannot lift its own, and a row that an open erasure blocks is no candidate any
 * more, so no later page would come by it. Lifting the mark of a sweep that is only slow is safe: it removes a row by its own mark alone.
 */
export const markAfter = (previous: number | undefined, now: number): number =>
  Math.max(now, Math.abs(previous ?? 0) + 1);

/** What stays on a tree whose fence row went: it is collected for good, and no sweep's mark. */
export const COLLECTED = 0;

/** How old a mark is once its sweep is taken for dead: twice the lease, far beyond a look's budget. */
const STALE_AFTER = EXECUTION_LEASE * 2;

/** The marks a sweep alive at `now` can have set; one from the future was set by a clock that went back. */
export const livingMarks = (now: number): { readonly from: number; readonly to: number } => ({
  from: now - STALE_AFTER,
  to: now + STALE_AFTER,
});
