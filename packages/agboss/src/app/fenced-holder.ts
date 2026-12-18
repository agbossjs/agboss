import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { ExecutionLeases } from "./execution-leases.js";

/**
 * Whether the holder's own `token` is under its tree's fence (#1341c, #1458, #1694): an `Immediate`
 * pause or the framework's hold raised `fencedThroughToken` to it — an unpause leaves it there —, so
 * every write under it, an undo's too, is refused as the pause. A read that fails, or a holder with no
 * token, counts as fenced: an end on a lease taken anew is right either way.
 */
export async function isFencedHolder(
  leases: Pick<ExecutionLeases, "pauseOf">,
  tree: ExecutionTree,
  token: number | undefined,
): Promise<boolean> {
  if (token === undefined) return true;
  try {
    const { fencedThroughToken } = await leases.pauseOf(tree);
    return fencedThroughToken !== undefined && token <= fencedThroughToken;
  } catch {
    return true;
  }
}
