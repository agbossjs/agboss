import { StoreError } from "../core/error-families/store-errors.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { RootExecutionQueueRepository } from "../infrastructure/root-execution-queue.repository.js";
import { runConfig } from "../run/paused.js";
import { readingGraphOf } from "../run/run-budgets.js";
import type { AppDeps } from "./app-deps.js";
import { rootRecordOf } from "./ended-tree.js";
import { errorOfClass } from "./handed-over-error.js";
import type { ExecutionLeases } from "./execution-leases.js";
import { treeOf } from "./tree-ends.js";
import type { TreeState } from "./tree-move-types.js";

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
}

/**
 * Whether a `running` root the recovery sweep found is the queue's to start: its row is open and it never began. A claimed row
 * is put back when the tree's lease is free — looked at under it, so a worker that is starting the root is never disturbed.
 */
export async function isLeftToQueue(parts: UnbegunRootParts, state: TreeState): Promise<boolean> {
  const { deps, rootQueue, leases } = parts;
  const row = await rootQueue.findByTenantIdAndExecutionId(state.tenantId, state.runId);
  if (row === undefined || !NOT_BEGUN.includes(row.status)) return false;
  if (await hasCheckpoint(deps, treeOf(state))) return false;
  const lease = await leases.tryHold(treeOf(state));
  if (lease === undefined) return true;
  try {
    if (!(await isUnbegun(deps, state))) return false;
    if (row.claimedAt !== undefined)
      await rootQueue.requeueIfClaimed(row.tenantId, row.executionId, row.claimedAt);
    return true;
  } finally {
    await lease.release();
  }
}
