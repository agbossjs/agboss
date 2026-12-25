import type { HeldExecutionLease } from "./execution-leases.js";
import { heldAtPlan } from "./framework-hold.js";
import { orReleased } from "./lease-guard.js";
import { readingLimitReached, takeoverLimitReached } from "./takeover-limit.js";
import { treeOf } from "./tree-ends.js";
import type { TreeMoveParts, TreeState } from "./tree-move-types.js";
import type { ExecutionOutput } from "./types.js";

/** The tree held when its holders died too often without progress (#1878), counted before its pass; `undefined`: it goes on under `lease`. */
export function heldAtTakeoverLimit(
  parts: TreeMoveParts,
  state: TreeState,
  lease: HeldExecutionLease,
): Promise<ExecutionOutput | undefined> {
  const { runId, threadId, tenantId } = state;
  return orReleased(lease, async () => {
    const tree = { tenantId, rootExecutionId: runId };
    const taken = { tree, executionId: runId, threadId, checkpointThread: runId };
    const reached = await takeoverLimitReached(parts, taken, lease.taken, lease.reading);
    return reached === undefined ? undefined : await heldAtPlan(parts, state, lease, reached);
  });
}

/** The tree held when its holders died one after another while they read it (#1878), asked before this one reads it; else `undefined`. */
export function heldUnread(
  parts: Pick<TreeMoveParts, "deps" | "leases" | "trees">,
  state: TreeState,
  lease: HeldExecutionLease,
): Promise<ExecutionOutput | undefined> {
  return orReleased(lease, async () => {
    const taken = { tree: treeOf(state), executionId: state.runId };
    const reached = await readingLimitReached(parts, taken, lease.reading);
    return reached === undefined ? undefined : await heldAtPlan(parts, state, lease, reached);
  });
}
