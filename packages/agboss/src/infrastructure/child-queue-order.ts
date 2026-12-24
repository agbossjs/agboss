import { ExecutionRecordStatus } from "./execution-record.repository.js";
import { ChildPlacement } from "../flow/child-placement.js";
import { compareText } from "./in-memory-erase.js";
import { mayClaim, type ChildClaimEligibility } from "./child-claim.js";
import type {
  ChildExecutionQueueCounts,
  QueuedChildExecution,
} from "./child-execution-queue.repository.js";

/** How a child queue counts and orders its rows: the same in memory and in a store of the application's own. */

/** The depth of `children`: what `countByStatus()` answers for these rows. */
export function queueCountsOf(children: Iterable<QueuedChildExecution>): ChildExecutionQueueCounts {
  let queued = 0;
  let running = 0;
  let oldest: number | undefined;
  for (const child of children) {
    if (child.status === ExecutionRecordStatus.Running) running += 1;
    if (child.status !== ExecutionRecordStatus.Queued) continue;
    queued += 1;
    const at = child.queuedAt.getTime();
    oldest = oldest === undefined ? at : Math.min(oldest, at);
  }
  return { queued, running, oldestQueuedAt: oldest === undefined ? undefined : new Date(oldest) };
}

/** The order of the claims: the deepest first, then the longest waiting. */
export const claimOrder = (left: QueuedChildExecution, right: QueuedChildExecution): number =>
  right.depth - left.depth || left.queuedAt.getTime() - right.queuedAt.getTime();

/** The base order of a fair claim (#1616): `claimOrder`, then by id — `ORDER BY depth DESC, …, queued_at, execution_id`. */
export const fairClaimOrder = (left: QueuedChildExecution, right: QueuedChildExecution): number =>
  claimOrder(left, right) || compareText(left.executionId, right.executionId);

/** A `Paused` child (resumed) or a `Running` claim whose worker lost its lease may be queued again. */
export const canRequeue = (stored: QueuedChildExecution, next: QueuedChildExecution): boolean =>
  stored.status === ExecutionRecordStatus.Paused ||
  (stored.status === ExecutionRecordStatus.Running &&
    next.claimedAt !== undefined &&
    stored.claimedAt?.getTime() === next.claimedAt.getTime());

/** The `Queued` rows the general claim may take, in claim order: not `IsolatedWorker`, not excluded for `instanceId`, within the build's eligibility (#1465). */
export const generalClaimable = (
  children: Iterable<QueuedChildExecution>,
  instanceId: string,
  eligibility: ChildClaimEligibility | undefined,
): QueuedChildExecution[] =>
  [...children]
    .filter(
      (child) =>
        child.status === ExecutionRecordStatus.Queued &&
        child.placement !== ChildPlacement.IsolatedWorker &&
        child.excludeInstanceId !== instanceId &&
        mayClaim(child, eligibility),
    )
    .sort(claimOrder);

/** The `Queued` `IsolatedWorker` rows in claim order, within the build's eligibility (#1465). */
export const isolatedClaimable = (
  children: Iterable<QueuedChildExecution>,
  eligibility: ChildClaimEligibility | undefined,
): QueuedChildExecution[] =>
  [...children]
    .filter(
      (child) =>
        child.status === ExecutionRecordStatus.Queued &&
        child.placement === ChildPlacement.IsolatedWorker &&
        mayClaim(child, eligibility),
    )
    .sort(claimOrder);

/** The row as the instance `instanceId` claimed it at `at`: `Running`, with who claimed it and when. */
export const claimedRow = (
  child: QueuedChildExecution,
  instanceId: string,
  at: Date,
): QueuedChildExecution => ({
  ...child,
  status: ExecutionRecordStatus.Running,
  instanceId,
  claimedAt: at,
  isWaiting: undefined,
});
