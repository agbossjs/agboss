import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { ExecutionLeases } from "./execution-leases.js";
import { InterruptMode } from "./interrupt-types.js";
import { ExecutionPausedError } from "./lease-stopped.js";

/**
 * What a holder aborts its run with when its tree is paused from outside (#1341c); the reason rides in
 * `details`, and `cause` is what ended a fenced holder's run instead (#1694).
 */
export const pausedErrorOf = (
  threadId: string,
  reason?: string,
  cause?: unknown,
): ExecutionPausedError =>
  new ExecutionPausedError({
    message: `thread "${threadId}" was paused`,
    ...(reason === undefined ? {} : { details: { reason } }),
    ...(cause === undefined ? {} : { cause }),
  });

/**
 * The pause of a tree as its lease row holds it — the database is the authority (D6): how it
 * reaches a step in flight and the error to stop it with; `undefined` when the tree is not paused or
 * the store does not answer (asked again at the next look: a read that fails never parks a run).
 */
export async function pausedTreeOf(
  leases: Pick<ExecutionLeases, "pauseOf"> | undefined,
  tree: ExecutionTree,
  threadId: string,
): Promise<{ readonly mode: InterruptMode; readonly error: ExecutionPausedError } | undefined> {
  const marks = await leases?.pauseOf(tree).catch(() => undefined);
  if (marks?.pause === undefined) {
    // the framework's hold (#1458) is an `Immediate` freeze: the run is aborted, the pass parks the tree as held
    return marks?.hold === undefined
      ? undefined
      : { mode: InterruptMode.Immediate, error: pausedErrorOf(threadId) };
  }
  return { mode: marks.pause.mode, error: pausedErrorOf(threadId, marks.pause.reason) };
}
