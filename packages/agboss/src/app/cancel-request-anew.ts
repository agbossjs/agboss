import type { ExecutionOutput } from "./types.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { ExecutionLeaseLostError } from "./lease-lost.js";
import type { TreeState } from "./tree-move-types.js";
import type { EndedTreeUndo } from "./tree-unwind.js";
import { withTreeOrigin } from "./tree-origin.js";
import { interruptCauseOf, isStop } from "./interrupt-requests.js";
import type { CancelParts } from "./cancel-requests.js";
import { treeOf } from "./tree-ends.js";

/**
 * The tree with its origin, read from its checkpoint. A stop undoes nothing, so it needs no checkpoint: one that cannot be read
 * costs its events the origin and never the stop, which would else fail at every sweep. A cancel's undo needs it, and rejects.
 */
export async function knownToEnd(parts: CancelParts, state: TreeState): Promise<TreeState> {
  try {
    return await withTreeOrigin(parts.deps, state);
  } catch (error) {
    const cause = await interruptCauseOf(parts, treeOf(state), state.threadId).catch(
      () => undefined,
    );
    if (isStop(cause)) return state;
    throw error;
  }
}

/**
 * A parking holder's tree with a request, ended on a lease taken anew (#1341c, #1694): at a token
 * above the fence, which its own token is under — the stale step stays fenced, the undo is not.
 */
export async function endedAnewWith(
  parts: CancelParts,
  state: TreeState,
  held: Pick<HeldExecutionLease, "release">,
  endHeld: (
    parts: CancelParts,
    state: TreeState,
    sweep?: undefined,
    undo?: EndedTreeUndo,
  ) => Promise<ExecutionOutput | Error | undefined>,
  undo?: EndedTreeUndo,
): Promise<ExecutionOutput | Error> {
  await held.release();
  const ended = await endHeld(parts, state, undefined, undo);
  if (ended === undefined) throw new ExecutionLeaseLostError({ rootExecutionId: state.runId });
  return ended;
}
