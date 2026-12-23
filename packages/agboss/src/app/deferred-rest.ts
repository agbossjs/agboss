import { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import { isCheckpointUnreadable } from "./checkpoint-readable.js";
import { endedWithoutPass } from "./ended-tree.js";
import { rootTakeOf } from "./execution-leases.js";
import { treeOf } from "./tree-ends.js";
import { treeEndedWith } from "./deferred-end.js";
import type { HeldPass, TreeMoveParts, TreeState } from "./tree-move-types.js";
import type { ExecutionOutput } from "./types.js";

/**
 * The end a fenced holder deferred (#1694, `deferred-end.ts`), at its rest: its own lease (at or under
 * the fence) released, the tree's taken anew — above the fence — and the tree ended there with what
 * ended its run: the undo run once, the record ended failed (cancelled for a cancel), the end
 * observed. Its cancelled output, or the final error the moving call rejects with. `undefined` when
 * the framework holds the tree or its checkpoint cannot be read (or that cannot be told): nothing
 * is ended, the tree parks, its `@agboss/unwinding` mark is what the take after the lift ends it with.
 */
export async function endedDeferredAtRest(
  parts: Pick<TreeMoveParts, "deps" | "paused" | "trees" | "clock" | "leases">,
  state: TreeState,
  held: Pick<HeldPass, "lease" | "undo">,
  cause: unknown,
): Promise<ExecutionOutput | undefined> {
  const tree = treeOf(state);
  const marks = await parts.leases.pauseOf(tree).catch(() => undefined);
  if (marks === undefined || marks.hold !== undefined) return undefined;
  if (await isCheckpointUnreadable(parts.deps, state)) return undefined;
  await held.lease.release();
  const take = rootTakeOf(parts.deps.pause, state, LeaseTakeoverReason.Unwinding);
  const lease = await parts.leases.hold(tree, undefined, take);
  try {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    const end = { cause: error, signal: lease.signal, lease, undo: held.undo };
    const ended = await endedWithoutPass(parts, state, end);
    if (ended.output !== undefined) return ended.output;
    // its record is kept and its keys are gone: the pass that throws it ends nothing again (#1700)
    throw treeEndedWith(ended.error);
  } finally {
    await lease.release();
  }
}
