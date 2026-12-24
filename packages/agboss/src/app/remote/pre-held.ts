import type {
  ChildExecutionQueueRepository,
  QueuedChildExecution,
} from "../../infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { ExecutionLeases, HeldExecutionLease } from "../execution-leases.js";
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

/** Whether the framework holds the child's tree (#1763); a store that does not answer says no, the child's worker meets the hold itself. */
export async function isTreeHeld(
  { leases }: { readonly leases: Pick<ExecutionLeases, "pauseOf"> },
  { tenantId, rootExecutionId }: QueuedChildExecution,
): Promise<boolean> {
  const marks = await leases.pauseOf({ tenantId, rootExecutionId }).catch(() => undefined);
  return marks?.hold !== undefined;
}

/** The row of a running child a reclaim puts back in the queue: queued, as of `queuedAt`. */
export const requeuedOf = (
  current: QueuedChildExecution,
  queuedAt: Date,
): QueuedChildExecution => ({
  ...current,
  status: ExecutionRecordStatus.Queued,
  queuedAt,
});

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
