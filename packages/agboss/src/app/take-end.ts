import { orReleased } from "./lease-guard.js";
import { isUnwinding } from "../flow/runtime/compensation/unwinding-marks.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { frozenOutputOf } from "./external-pause.js";
import { heldUndoOutputOf } from "./held-undo.js";
import { treeOf } from "./tree-ends.js";
import type { TreeMoveParts, TreeState } from "./tree-move-types.js";
import type { ExecutionOutput } from "./types.js";

/**
 * What ends a tree at a lease take, the one place a resume, a recovery and an expiry all pass: a
 * cancel or stop request (#360, #1341b) ends it as cancelled or stopped; an undo under way (#340
 * PR 4) is finished; a tree paused from outside (#1341c) rests with its output — the answer that
 * brought the take stays recorded and the sweep's wake takes it after the unpause. The lease is
 * released when the tree ended or a read here fails (#1609); `undefined` otherwise, the take goes on.
 */
export async function endedAtTakeOf(
  parts: TreeMoveParts,
  state: TreeState,
  lease: HeldExecutionLease,
  /** The take of `app.unpause`: the tree frozen from outside is the very thing being lifted. */
  isUnpausing = false,
): Promise<ExecutionOutput | Error | undefined> {
  try {
    return await endedOrFrozen(parts, state, lease, isUnpausing);
  } catch (error) {
    // #1763: its undo cannot go on — the tree is held, and that is what the taking call resolves with
    return heldUndoOutputOf(parts, state, error);
  }
}

async function endedOrFrozen(
  parts: TreeMoveParts,
  state: TreeState,
  lease: HeldExecutionLease,
  isUnpausing: boolean,
): Promise<ExecutionOutput | Error | undefined> {
  const { endedAtTake } = await lazyLoad(import("./cancel-requests.js"));
  const cancelled = await endedAtTake(parts, state, lease);
  if (cancelled !== undefined) return cancelled;
  if (await orReleased(lease, () => isUnwinding(parts.trees, treeOf(state)))) {
    const { endedUnwindingAtTake } = await lazyLoad(import("./unwinding-takeover.js"));
    return await endedUnwindingAtTake(parts, state, lease);
  }
  return isUnpausing ? undefined : frozenOutputOf(parts, state, lease);
}
