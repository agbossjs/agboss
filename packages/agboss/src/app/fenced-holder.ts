import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { ExecutionLeases } from "./execution-leases.js";

/**
 * Whether the holder's own `token` is under its tree's fence (#1341c, #1458, #1694): an `Immediate`
 * pause or the framework's hold raised `fencedThroughToken` to it — an unpause leaves it there —, so
 * every write under it, an undo's too, is refused as the pause. `unknown` is the answer when the
 * fence cannot be read (a read that fails, a holder with no token): `true` (fail closed) only where
 * both answers end the tree — at rest, where the end on a lease taken anew is right either way —,
 * `false` (fail open) where "fenced" would end nothing — a pass's undo, which a fenced tree's store
 * refuses on its own, as it did before #1694.
 */
export async function isFencedHolder(
  leases: Pick<ExecutionLeases, "pauseOf">,
  tree: ExecutionTree,
  token: number | undefined,
  unknown: boolean,
): Promise<boolean> {
  if (token === undefined) return unknown;
  try {
    const { fencedThroughToken } = await leases.pauseOf(tree);
    return fencedThroughToken !== undefined && token <= fencedThroughToken;
  } catch {
    return unknown;
  }
}
