import { ExecutionError } from "../core/error-families/run-errors.js";
import { isCheckpointUnreadable } from "./checkpoint-readable.js";
import type { EndedTreeParts } from "./ended-tree.js";
import { InterruptKind } from "./interrupt-requests.js";
import { treeOf } from "./tree-ends.js";
import type { TreeState } from "./tree-move-types.js";
import { assertRead } from "./unread-tree.js";

/** `app.cancel` of a tree whose checkpoint no key opens: refused, nothing changed (ids only, never a value). */
export const undoBlockedError = (state: TreeState): ExecutionError.HoldUndoBlocked =>
  new ExecutionError.HoldUndoBlocked({
    message: `execution ${state.runId} cannot be cancelled: its checkpoint cannot be unsealed, so its undo cannot be read — restore the PII secret and cancel again, or stop it (app.stop)`,
  });

/**
 * A cancel of a tree whose checkpoint no key opens is refused (`ExecutionError.HoldUndoBlocked`) before it writes
 * anything; a stop undoes nothing and is not asked.
 */
export async function assertUndoReadable(
  { deps, trees }: Pick<EndedTreeParts, "deps" | "trees">,
  state: TreeState,
  command?: { readonly kind?: InterruptKind | undefined },
): Promise<void> {
  if (command?.kind === InterruptKind.Stop) return;
  await assertRead(trees, treeOf(state));
  if (await isCheckpointUnreadable(deps, state)) throw undoBlockedError(state);
}
