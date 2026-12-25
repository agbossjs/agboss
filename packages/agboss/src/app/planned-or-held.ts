import type { HeldExecutionLease } from "./execution-leases.js";
import { heldAtPlan } from "./framework-hold.js";
import { releasedWith } from "./lease-guard.js";
import type { TreeMoveParts, TreeState } from "./tree-move-types.js";
import type { ExecutionOutput } from "./types.js";

/**
 * What `plan` read of a tree whose lease is held, or the output of the tree it held instead (`heldAtPlan`: a checkpoint no key opens, #1401).
 * Any other error gives the lease back and rejects.
 */
export async function plannedOrHeld<TPlanned>(
  parts: Pick<TreeMoveParts, "deps" | "leases">,
  state: TreeState,
  lease: HeldExecutionLease,
  plan: () => Promise<TPlanned>,
): Promise<{ readonly planned?: TPlanned; readonly held?: ExecutionOutput }> {
  try {
    return { planned: await plan() };
  } catch (error) {
    const held = await heldAtPlan(parts, state, lease, error);
    return held === undefined ? releasedWith(lease, error) : { held };
  }
}
