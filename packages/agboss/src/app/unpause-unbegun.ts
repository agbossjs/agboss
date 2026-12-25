import { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import { isUnclaimedRoot } from "../infrastructure/root-queue-results.js";
import type { CancelThreadParts } from "./cancel-thread.js";
import { rootTakeOf } from "./execution-leases.js";
import type { QueuedUnpauseOutput } from "./interrupt-types.js";
import { rootBarOf } from "./parked-roots.js";
import { liftedToQueue, type LiftedBy } from "./pause-queued.js";
import { treeOf } from "./tree-ends.js";
import type { TreeState } from "./tree-move-types.js";
import { hasCheckpoint, isUnbegun, queuedAgain } from "./unbegun-root.js";

type UnbegunParts = Pick<CancelThreadParts, "deps" | "leases" | "rootQueue">;

/** The root's row while it still has a start to come: queued, parked or claimed. */
async function openRowOf(
  { rootQueue }: Pick<UnbegunParts, "rootQueue">,
  { tenantId, runId }: TreeState,
): Promise<QueuedRootExecution | undefined> {
  const row = await rootQueue.findByTenantIdAndExecutionId(tenantId, runId);
  if (row === undefined) return undefined;
  return isUnclaimedRoot(row) || row.status === ExecutionRecordStatus.Running ? row : undefined;
}

/**
 * `app.unpause` of a root whose record a worker moved to `running` and that has no checkpoint (#1890): the worker met the pause before
 * the first step, or died there. There is nothing to continue, so the root goes back to the queue, under its tree's lease: a worker that
 * is still parking it finishes first. `undefined` when the root began, is over, is held, was lifted meanwhile or is another holder's by now: the tree's move decides.
 */
export async function requeuedUnbegun(
  parts: UnbegunParts,
  state: TreeState,
  signal: AbortSignal | undefined,
  by: LiftedBy,
): Promise<QueuedUnpauseOutput | undefined> {
  const { deps, leases } = parts;
  const tree = treeOf(state);
  if ((await openRowOf(parts, state)) === undefined || (await hasCheckpoint(deps, tree)))
    return undefined;
  const take = rootTakeOf(deps.pause, state, LeaseTakeoverReason.Resumed);
  const lease = await leases.hold(tree, signal, take);
  try {
    const row = await openRowOf(parts, state);
    if (row === undefined || (await rootBarOf(leases, row)) !== "paused") return undefined;
    if ((await leases.pauseOf(tree)).hold !== undefined) return undefined;
    if (!(await isUnbegun(deps, state))) return undefined;
    if (!(await queuedAgain(deps, state, lease))) return undefined;
    return await liftedToQueue(parts, row, by, row.claimedAt);
  } finally {
    await lease.release();
  }
}
