import type {
  ExecutionLeaseRepository,
  TreeMarks,
} from "../infrastructure/execution-lease.repository.js";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../infrastructure/root-execution-queue.repository.js";

/**
 * A root paused before it began (#1890): `app.pause` marks its tree and parks its row, so no worker claims it and it is no demand;
 * `app.unpause` queues the row again, in its place, and clears the mark. The mark decides and the row follows it: whoever moves a
 * row reads the mark again after the move, so of a pause, an unpause and a claim at once the last mark wins. A crash between the
 * two writes of either call leaves a queued row whose tree is marked: it asks for a worker, which parks it, and nothing is lost. A
 * parked row with no mark (a worker parked it as the mark was cleared, and died with the caller) is the sweep's. A cancel or a stop beats a pause: such a root goes back to the queue, where a worker ends it by the mark.
 */

/** What following the mark needs: the marks and the queue. */
export interface ParkedRootParts {
  readonly leases: Pick<ExecutionLeaseRepository, "markedOf">;
  readonly rootQueue: Pick<
    RootExecutionQueueRepository,
    "parkByTenantIdAndExecutionId" | "unparkByTenantIdAndExecutionId" | "requeueIfClaimed"
  >;
}

type RootKey = Pick<QueuedRootExecution, "tenantId" | "executionId">;

/** What a tree's marks say of a root that did not begin: it ends, it waits for `app.unpause`, or it may start. */
export type RootBar = "ending" | "paused" | "none";

const barOf = ({ isCancelRequested, stop, pause }: TreeMarks): RootBar => {
  if (isCancelRequested || stop !== undefined) return "ending";
  return pause === undefined ? "none" : "paused";
};

/** The bar of a root's tree, in one read of its marks; a store error rejects. */
export const rootBarOf = async (
  leases: ParkedRootParts["leases"],
  { tenantId, executionId }: RootKey,
): Promise<RootBar> => barOf(await leases.markedOf({ tenantId, rootExecutionId: executionId }));

/** The bar of a root's tree, `undefined` when it cannot be read (#1609): unknown is no proof of none. */
export const knownRootBar = (
  leases: ParkedRootParts["leases"],
  root: RootKey,
): Promise<RootBar | undefined> => rootBarOf(leases, root).catch(() => undefined);

/**
 * The row made what its tree's marks say: parked while the tree is paused, queued while it is not. Read again after each move,
 * until one changes nothing. With `claimedAt` the row is this worker's claim, which only it parks. Whether the tree is paused.
 */
export async function parkedAsMarked(
  { leases, rootQueue }: ParkedRootParts,
  root: RootKey,
  claimedAt?: Date,
): Promise<boolean> {
  const { tenantId, executionId } = root;
  let claim = claimedAt;
  for (;;) {
    const isPaused = (await rootBarOf(leases, root)) === "paused";
    const isMoved = isPaused
      ? await rootQueue.parkByTenantIdAndExecutionId(tenantId, executionId, claim)
      : await rootQueue.unparkByTenantIdAndExecutionId(tenantId, executionId);
    if (!isMoved) return isPaused;
    claim = undefined;
  }
}

/**
 * A claimed root whose tree is paused, given up by its worker before a step ran: parked, or — unpaused meanwhile — back in the
 * queue. `false` when a store did not answer: the claim is as it was.
 */
export async function claimParked(
  parts: ParkedRootParts,
  row: QueuedRootExecution,
): Promise<boolean> {
  const { tenantId, executionId, claimedAt } = row;
  try {
    const isPaused = await parkedAsMarked(parts, row, claimedAt);
    if (!isPaused && claimedAt !== undefined)
      await parts.rootQueue.requeueIfClaimed(tenantId, executionId, claimedAt);
    return true;
  } catch {
    return false;
  }
}
