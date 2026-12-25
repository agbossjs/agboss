import type {
  ChildExecutionQueueRepository,
  QueuedChildExecution,
} from "../../infrastructure/child-execution-queue.repository.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { ExecutionLeases, HeldExecutionLease } from "../execution-leases.js";
import { isFrozenAtOnce, isRootOver, type ChildWatchParts } from "./child-watch.js";
import { requeueIfStillClaimed } from "./look-pacing.js";

/**
 * A reclaimed child's lease kept for one look's own claim (#720): the look took it out of `preHeld` when it
 * started the child, so one still there is the look's that started nothing — it gets its lease back, once,
 * and is forgotten, never taken by the child's next claim.
 */
export async function releasedUnlessUsed(
  preHeld: Map<string, HeldExecutionLease>,
  key: string,
  lease: HeldExecutionLease,
): Promise<void> {
  if (preHeld.get(key) !== lease) return;
  preHeld.delete(key);
  await lease.release();
}

/**
 * Whether a child of the tree is not to be put back in the queue: the framework holds the tree (#1763), an operator paused it at
 * once (`Immediate`, #1341c) or its root ended (#1892). Its worker would park it before its first step, and its waiting parent, woken by that, would tell of it
 * again, without end. Lifted, the parent waits for it again. A child of a tree paused `AfterStep` goes on: its parent rests only once it ended. A store that does not answer says no, the child's worker meets it itself.
 */
export async function isTreeStill(
  parts: {
    readonly leases: Pick<ExecutionLeases, "pauseOf">;
    readonly records: ChildWatchParts["records"];
  },
  row: QueuedChildExecution,
): Promise<boolean> {
  const { tenantId, rootExecutionId } = row;
  const marks = await parts.leases.pauseOf({ tenantId, rootExecutionId }).catch(() => undefined);
  if (isFrozenAtOnce(marks)) return true;
  return isRootOver(parts, row);
}

/** A child claimed while its workers were being stopped (#1865) goes back to the queue, never begun; one that cannot is left to a later look. */
export async function childGivenBack(
  { queue, log }: { readonly queue: ChildExecutionQueueRepository; readonly log: FrameworkLog },
  row: QueuedChildExecution,
  own: () => void,
): Promise<void> {
  try {
    await requeueIfStillClaimed(queue, row, own);
  } catch (error) {
    const { executionId, tenantId } = row;
    const text = `the child ${executionId}, claimed during the stop, could not be put back: ${String(error)}`;
    log.warn("child-queue.failed", text, { executionId, tenantId });
  }
}
