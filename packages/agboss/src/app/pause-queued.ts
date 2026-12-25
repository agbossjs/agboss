import { withinChange } from "../core/made-change.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import { isParkedRoot, isUnclaimedRoot } from "../infrastructure/root-queue-results.js";
import type { ThreadAccess } from "../run/thread.js";
import { StatusTrigger, ThreadStatus } from "../turns/index.js";
import { recordBeforeWithdrawal } from "./cancel-queued-record.js";
import type { CancelThreadParts } from "./cancel-thread.js";
import { PauseRequestState, type QueuedUnpauseOutput } from "./interrupt-types.js";
import { parkedAsMarked } from "./parked-roots.js";

/**
 * `app.pause` and `app.unpause` of a thread's roots that did not begin (#1890): they wait in the durable queue, or a worker just
 * claimed them. No lease is taken and no step is run here: the tree's mark, then the row (`parked-roots.ts`).
 */

/** What these calls need of the thread's app. */
type QueuedParts = Pick<CancelThreadParts, "deps" | "leases" | "rootQueue">;

/** A record's status is text: it may be compared with this. */
const QUEUED: string = ExecutionRecordStatus.Queued;

/** The caller's roots of the thread that did not begin: nobody has the row, or its claimer has not moved the record yet. */
async function unbegunRoots(
  { deps, rootQueue }: QueuedParts,
  { tenantId, threadId, ownerId, anyOwner }: ThreadAccess,
): Promise<readonly QueuedRootExecution[]> {
  const workflow = deps.config.name;
  const rows = await rootQueue.findOpenByThread({
    tenantId,
    threadId,
    workflow,
    ownerId,
    anyOwner,
  });
  const unbegun: QueuedRootExecution[] = [];
  for (const row of rows) {
    if (!isUnclaimedRoot(row)) {
      const record = await deps.turns.findByTenantIdAndRunId(tenantId, row.executionId);
      if (record !== undefined && record.status !== QUEUED) continue;
    }
    unbegun.push(row);
  }
  return unbegun;
}

/** What a pause made of the thread's roots that did not begin, and which they are: no other look of the call takes them again. */
export interface QueuedPause {
  readonly state: PauseRequestState;
  readonly executionIds: ReadonlySet<string>;
}

/**
 * Pauses the thread's roots that did not begin: `Paused` when none of them is a worker's, `Pausing` when one is claimed — its
 * worker parks it before its first step. The record is there first, as before a withdrawal: a paused root can be found.
 */
export async function pausedQueued(
  parts: QueuedParts,
  access: ThreadAccess,
  mark: (tree: ExecutionTree, status: ThreadStatus) => Promise<void>,
): Promise<QueuedPause> {
  const executionIds = new Set<string>();
  let state: PauseRequestState = PauseRequestState.NotRunning;
  for (const row of await unbegunRoots(parts, access)) {
    const { tenantId, executionId } = row;
    if (isUnclaimedRoot(row)) await recordBeforeWithdrawal(parts.deps, row);
    await mark({ tenantId, rootExecutionId: executionId }, ThreadStatus.ExternallyPaused);
    executionIds.add(executionId);
    const now = await withinChange(async () => {
      await parkedAsMarked(parts, row);
      return parts.rootQueue.findByTenantIdAndExecutionId(tenantId, executionId);
    });
    if (now?.status === ExecutionRecordStatus.Running) state = PauseRequestState.Pausing;
    if (now === undefined || !isUnclaimedRoot(now)) continue;
    // once more for a row its worker gave back meanwhile, maybe before it wrote the record that `enqueue` could not (#1609)
    await recordBeforeWithdrawal(parts.deps, now);
    if (state !== PauseRequestState.Pausing) state = PauseRequestState.Paused;
  }
  return { state, executionIds };
}

/** Who lifts the pause, and why, as the thread's status history says it. */
export interface LiftedBy {
  readonly ownerId?: string | undefined;
  readonly reason?: string | undefined;
}

/**
 * One root back in the queue, in its first place, and its mark cleared. The row goes before the mark: a call that dies in between
 * leaves a queued row, which asks for a worker, and a tree still paused. The row is looked at once more after it, since a worker that
 * saw the mark in between parked it again. `claimedAt`: a claim whose worker is gone, given up here; its caller holds the tree's lease.
 */
export async function liftedToQueue(
  parts: Pick<QueuedParts, "leases" | "rootQueue">,
  row: QueuedRootExecution,
  by: LiftedBy,
  claimedAt?: Date,
): Promise<QueuedUnpauseOutput> {
  const { tenantId, threadId, executionId, queuedAt } = row;
  if (claimedAt === undefined)
    await parts.rootQueue.unparkByTenantIdAndExecutionId(tenantId, executionId);
  else await parts.rootQueue.requeueIfClaimed(tenantId, executionId, claimedAt);
  await parts.leases.unpause(
    { tenantId, rootExecutionId: executionId },
    {
      ...{ tenantId, threadId, toStatus: ThreadStatus.Queued, trigger: StatusTrigger.Unpause },
      ...(by.ownerId === undefined ? {} : { actor: by.ownerId }),
      ...(by.reason === undefined ? {} : { reason: by.reason }),
    },
  );
  await withinChange(() => parkedAsMarked(parts, row));
  return { status: "queued", executionId, threadId, tenantId, queuedAt };
}

/** The longest-waiting root an unpause queued again, and every one it looked at. */
export interface QueuedUnpause {
  readonly output?: QueuedUnpauseOutput;
  readonly executionIds: ReadonlySet<string>;
}

/**
 * Lifts the pause of the thread's roots that did not begin (`liftedToQueue`). It does not wait for a worker, which may take the root
 * much later. A repeat finishes a call that died half way, whichever of its two writes it left.
 */
export async function unpausedQueued(
  parts: QueuedParts,
  access: ThreadAccess,
  by: LiftedBy,
): Promise<QueuedUnpause> {
  const executionIds = new Set<string>();
  let output: QueuedUnpauseOutput | undefined;
  for (const row of await unbegunRoots(parts, access)) {
    const { tenantId, executionId } = row;
    executionIds.add(executionId);
    const { pause } = await parts.leases.pauseOf({ tenantId, rootExecutionId: executionId });
    if (pause === undefined && !isParkedRoot(row)) continue;
    const lifted = await liftedToQueue(parts, row, by);
    if (output === undefined || lifted.queuedAt < output.queuedAt) output = lifted;
  }
  return { executionIds, ...(output === undefined ? {} : { output }) };
}
