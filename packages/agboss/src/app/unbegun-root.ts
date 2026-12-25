import { StoreError } from "../core/error-families/store-errors.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../infrastructure/root-execution-queue.repository.js";
import { isParkedRoot } from "../infrastructure/root-queue-results.js";
import { runConfig } from "../run/paused.js";
import { readingGraphOf } from "../run/run-budgets.js";
import type { AppDeps } from "./app-deps.js";
import { rootRecordOf } from "./ended-tree.js";
import { writtenEnd } from "../run/ended-record.js";
import { RecordEnd, StatusTrigger, ThreadStatus } from "../turns/index.js";
import { isHandedOver } from "./handed-over.js";
import { errorOfClass } from "./handed-over-error.js";
import { isHeld, isHeldUnbegun, isHeldUnread } from "./unbegun-takeover.js";
import type { ExecutionLeases, HeldExecutionLease, LeaseTake } from "./execution-leases.js";
import { orReleased } from "./lease-guard.js";
import { treeOf } from "./tree-ends.js";
import type { TreeMoveParts, TreeState } from "./tree-move-types.js";

/**
 * A root of the durable queue that never began (#1609): its record says `queued` or `running`, and its tree has no checkpoint.
 * A step runs only after the checkpoint before it is saved (`durability: "sync"`), so no checkpoint is no step: no action,
 * no tool, no agent's call. A memory compaction that is due comes before it, though, and is a model call: what it cost is told
 * to the root's record at once (`run/queued-turn.ts`), and it is made again only when its summary was not stored. The record alone does not tell: a worker moves it to `running` before the first checkpoint, and may die, or be given no answer by the store, in
 * between. Such a root is started, under its tree's lease, by whichever worker claims its row — never failed as a tree with
 * nothing to continue.
 */

/** A record's status is text: it may be compared with these. */
const { Queued, Running } = ExecutionRecordStatus;
const RUNNING_TEXT: string = Running;
const NOT_BEGUN: readonly string[] = [Queued, Running];

/** Whether the tree's own checkpoint thread (its root execution id) has a checkpoint. */
export async function hasCheckpoint(
  deps: AppDeps,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
): Promise<boolean> {
  const config = runConfig(tree.rootExecutionId, tree.tenantId);
  return (await readingGraphOf(deps).getState(config)).createdAt !== undefined;
}

/** Whether the root's record is `queued` or `running` and no step of it can have run. */
export async function isUnbegun(deps: AppDeps, state: TreeState): Promise<boolean> {
  const record = await rootRecordOf(deps, state);
  if (record === undefined || !NOT_BEGUN.includes(record.status)) return false;
  return !(await hasCheckpoint(deps, treeOf(state)));
}

/** Whether the record a compare-and-set from `queued` did not move is `running` for a root that never began. */
export const isMovedUnbegun = async (deps: AppDeps, state: TreeState): Promise<boolean> =>
  (await rootRecordOf(deps, state))?.status === RUNNING_TEXT && (await isUnbegun(deps, state));

/**
 * The record of a root that never began, `queued` again (#1890): its worker met a pause after it moved the record, and nobody runs the
 * root. A `running` record would ask for a worker for as long as the pause lasts. Written under the tree's `lease`, which the store
 * compares (#1850): a worker that stalled in this write would else put back a root that another one runs, and a cancel would then end it
 * as one that never paid. `false` when the tree is another holder's now: neither the root nor its row is the caller's.
 */
export async function queuedAgain(
  deps: AppDeps,
  state: TreeState,
  lease: HeldExecutionLease,
): Promise<boolean> {
  const record = await rootRecordOf(deps, state);
  if (record?.status !== RUNNING_TEXT || (await hasCheckpoint(deps, treeOf(state)))) return true;
  try {
    const end = await writtenEnd(
      { turns: deps.turns, lease },
      { runId: state.runId, turnId: record.id },
      { ...record, status: Queued },
      { toStatus: ThreadStatus.ExternallyPaused, trigger: StatusTrigger.Pause },
    );
    return end !== RecordEnd.LeaseLost;
  } catch (error) {
    if (isHandedOver(error)) return false;
    throw error;
  }
}

/** The errors of a store call with no verdict (`isStoreWithoutVerdict`), looked for behind another error. */
const WITHOUT_VERDICT: readonly (abstract new (...args: never[]) => Error)[] = [
  StoreError.CallTimeout,
  StoreError.OutcomeUnknown,
  StoreError.Unavailable,
  StoreError.LockTimeout,
];

/** Whether a store call with no verdict is behind `error`: nothing says that the root cannot run, so it is tried again. */
export const isStoreUnanswered = (error: unknown): boolean =>
  WITHOUT_VERDICT.some((type) => errorOfClass(error, type) !== undefined);

/** What leaving a root to the queue needs of its workflow's app. */
export interface UnbegunRootParts {
  readonly deps: AppDeps;
  readonly rootQueue: RootExecutionQueueRepository;
  readonly leases: ExecutionLeases;
  /** Where the takeovers of a root that never began are counted (#1878). */
  readonly trees: TreeMoveParts["trees"];
}

/** The record of a parked root `queued` again, while its row is still parked: one an unpause queued meanwhile is a claim's to begin. */
async function parkedPutRight(
  { deps, rootQueue }: Pick<UnbegunRootParts, "deps" | "rootQueue">,
  state: TreeState,
  lease: HeldExecutionLease,
): Promise<void> {
  const row = await rootQueue.findByTenantIdAndExecutionId(state.tenantId, state.runId);
  if (row !== undefined && isParkedRoot(row)) await queuedAgain(deps, state, lease);
}

/** A root nobody runs is the queue's again: a claimed row waits once more, a parked one (#1890) starts when `app.unpause` queues it. */
async function putRight(
  parts: Pick<UnbegunRootParts, "deps" | "rootQueue">,
  state: TreeState,
  row: QueuedRootExecution,
  lease: HeldExecutionLease,
): Promise<void> {
  if (isParkedRoot(row)) await parkedPutRight(parts, state, lease);
  else if (row.claimedAt !== undefined)
    await parts.rootQueue.requeueIfClaimed(row.tenantId, row.executionId, row.claimedAt);
}

/** What a sweep's look at a `running` root of the queue came to. */
export type QueuedRootLook =
  /** The queue's to start, another holder's, or held: nothing to recover here. */
  | { readonly isLeft: true }
  /** Not the queue's any more. `lease`: the one taken over from a dead holder to find that out, the recovery goes on under it. */
  | { readonly isLeft: false; readonly lease?: HeldExecutionLease };

/**
 * Whether a `running` root the recovery sweep found is the queue's to start: its row is open and it never began. That is looked at under the
 * tree's lease, so a worker that is starting the root is never disturbed, and a process that dies of that very look has left its note
 * (#1878); a claimed row is then put back, and the record of a parked one says `queued` again (#1890). The take tells whether the last
 * worker died, and is the last that can: it is counted here, or by the recovery that goes on under this lease. A held root stays as it is
 * until the lift.
 */
export async function lookedAtQueued(
  parts: UnbegunRootParts,
  state: TreeState,
  recovery: LeaseTake,
): Promise<QueuedRootLook> {
  const { deps, rootQueue, leases } = parts;
  const row = await rootQueue.findByTenantIdAndExecutionId(state.tenantId, state.runId);
  if (row === undefined) return { isLeft: false };
  if (!isParkedRoot(row) && !NOT_BEGUN.includes(row.status)) return { isLeft: false };
  if (await isHeld(leases, state)) return { isLeft: true };
  // a look is a takeover only when a holder died; without one the recovery takes the lease itself, and is recorded
  const lease = await leases.tryHold(treeOf(state), { ...recovery, isTakeover: false });
  if (lease === undefined) return { isLeft: true };
  return orReleased(lease, async () => {
    const isStopped = await isHeldUnread(parts, state, lease);
    const isBegun = !isStopped && !(await isUnbegun(deps, state));
    if (isBegun && lease.taken?.previousToken !== undefined) return { isLeft: false, lease };
    if (!isStopped && !isBegun && !(await isHeldUnbegun(parts, state, lease)))
      await putRight(parts, state, row, lease);
    await lease.release();
    return { isLeft: !isBegun };
  });
}
