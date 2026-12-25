import { ExecutionStoppedError } from "../../../app/lease-stopped.js";
import type { ExecutionTree } from "../../../infrastructure/execution-tree.repository.js";
import type { FrameLease } from "../../context/frame-lease.js";

/** The end of a run whose undo was refused: `app.stop` was accepted before it began. */
export class UndoStoppedError extends ExecutionStoppedError {}

/**
 * Rejects with `ExecutionStoppedError` when the tree's stop was accepted and no cancel outranks it: a failure takes no
 * `.onError` path in a stopped tree. One read of the row, for a failure a handler takes.
 */
export async function assertNotStopped(
  lease: FrameLease | undefined,
  tree: ExecutionTree,
): Promise<void> {
  const marks = await lease?.undoMarksOf?.(tree);
  if (marks === undefined) return;
  const isStopped = marks.stop !== undefined && !marks.isCancelRequested;
  if (isStopped || marks.isHeldStop === true) throw new UndoStoppedError();
}
