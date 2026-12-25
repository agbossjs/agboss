import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import { StatusTrigger } from "../turns/index.js";
import { rootRecordOf } from "./ended-tree.js";
import { raisedAndToldHold } from "./framework-hold.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { readingLimitReached, takeoverLimitReached } from "./takeover-limit.js";
import { treeOf } from "./tree-ends.js";
import type { TreeMoveParts, TreeState } from "./tree-move-types.js";
import { runningOutcome } from "../run/execute.js";

/**
 * A root of the durable queue whose workers die before its first checkpoint (#1878): it is started by a claim each time, never recovered,
 * so the takeovers are counted where a claim or the sweep takes its lease. Once held its row stays claimed (`Running`) and its record
 * `running`, which no claim takes and no look at stuck rows puts back; the sweep leaves it alone while the hold stands and puts it back in
 * the queue after the lift (`lookedAtQueued`).
 */
type HoldParts = Pick<TreeMoveParts, "deps" | "trees" | "leases">;

/** Whether the framework holds the tree. */
export const isHeld = async (
  leases: Pick<TreeMoveParts["leases"], "pauseOf">,
  state: TreeState,
): Promise<boolean> => (await leases.pauseOf(treeOf(state))).hold !== undefined;

/** The lease a root was taken with. */
export type TakeOfRoot = Pick<HeldExecutionLease, "taken" | "reading">;

/**
 * Whether the tree of a root of the queue is held: already, or now, for its last holders died one after another while they read it. Asked
 * before anything of it is read, so nobody can tell yet whether it began: its row and its record stay as they are, and the sweep that finds
 * them after the lift reads it again.
 */
export async function isHeldUnread(
  parts: HoldParts,
  state: TreeState,
  { reading }: TakeOfRoot,
): Promise<boolean> {
  if (await isHeld(parts.leases, state)) return true;
  const taken = { tree: treeOf(state), executionId: state.runId };
  const reached = await readingLimitReached(parts, taken, reading);
  if (reached === undefined) return false;
  await raisedAndToldHold(parts, state, reached.reason, reached);
  return true;
}

/** Counts the takeover of a root that never began, under the lease just taken: whether its tree is held now. */
export async function isHeldUnbegun(
  parts: HoldParts,
  state: TreeState,
  lease: TakeOfRoot,
): Promise<boolean> {
  const { runId, threadId } = state;
  const taken = { tree: treeOf(state), executionId: runId, threadId, checkpointThread: runId };
  const reached = await takeoverLimitReached(parts, taken, lease.taken, lease.reading);
  if (reached === undefined) return false;
  await raisedAndToldHold(parts, state, reached.reason, reached);
  return true;
}

/** The record of a held root leaves `queued`: the look at stuck rows would put its row back, and a claim take it, at every sweep. */
export async function restedHeld(parts: HoldParts, state: TreeState): Promise<undefined> {
  const record = await rootRecordOf(parts.deps, state);
  if (record === undefined) return undefined;
  await parts.deps.turns.completeIfStatus(
    record.id,
    ExecutionRecordStatus.Queued,
    runningOutcome([], record.costUsd),
    { trigger: StatusTrigger.Start },
  );
  return undefined;
}
