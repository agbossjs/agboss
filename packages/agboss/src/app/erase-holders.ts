import { ErasureStatus, type ErasureJob } from "../infrastructure/execution-erasure.js";
import { TREE_CLOCK_SKEW_MARGIN } from "../infrastructure/ended-tree-gc.js";
import type { Progress } from "./erase-report.js";
import { RunnerLease } from "./erase-runner-lease.js";
import { POLL, RELEASED, save, type EraseSurface } from "./erase-surface.js";
import { EXECUTION_LEASE } from "./lease-fence.js";

/**
 * The end of an erasure: the request completes only once nobody trusts a lease of its trees any more, a child's on another
 * instance included. A root that is over, however long ago, does not say that its children are, and no store tells whether a
 * child's lease is held: so every request that marked a tree waits, once, from its last mark. A holder's trust runs from
 * before it asked for its last renewal, and no renewal asked for after the tree's mark counts (`unlessErased`): one lease
 * after the last mark it is over everywhere. The length of a lease is fixed, the same for every instance.
 */

/** The progress with the time every tree was marked by: kept from the runner that set the last mark. */
export const withMarkedAt = (progress: Progress, now: number, hasNewMark: boolean): Progress =>
  progress.markedAt === undefined || hasNewMark ? { ...progress, markedAt: now } : progress;

/** Whether the time is over by the clock of any instance: a lease after the marks, and what two instances' clocks may differ by. */
const isOver = (markedAt: number | undefined, now: number): boolean =>
  markedAt === undefined || now - markedAt >= EXECUTION_LEASE + TREE_CLOCK_SKEW_MARGIN;

/**
 * Whether the holders have stopped. A call waits for it, on its own monotonic clock from `marked`, when this runner had seen
 * every tree marked, and renews its hold on the request meanwhile. A look of the sweep never waits: it gives the request back
 * and answers `false`, and a later look completes it.
 */
export async function holdersStopped(
  surface: EraseSurface,
  job: ErasureJob,
  at: {
    readonly progress: Progress;
    readonly marked: number;
    readonly isLook: boolean;
    /** The latest mark across this request and any still-erasing fork (#1621). */
    readonly waitMarkedAt?: number | undefined;
  },
): Promise<boolean> {
  const { progress, marked, isLook, waitMarkedAt = progress.markedAt } = at;
  const { clock } = surface;
  if (isOver(waitMarkedAt, clock.now().getTime())) return true;
  if (isLook) {
    await save(surface, job, ErasureStatus.Erasing, progress, RELEASED);
    return false;
  }
  const lease = new RunnerLease(surface, job, { status: ErasureStatus.Erasing, progress });
  while (clock.monotonicNow() - marked < EXECUTION_LEASE) {
    await clock.sleep(POLL);
    await lease.renewed();
  }
  return true;
}
