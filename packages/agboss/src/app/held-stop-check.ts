import type { FrameLease } from "../flow/context/frame.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { AppDeps } from "./app-deps.js";
import { HELD_STOP_KEY } from "./interrupt-requests.js";

/** Result of checking whether a held tree accepted an `app.stop` (#1852). */
export type HeldStopStatus = "clear" | "stopped" | "missing";

const warnMissing = (
  deps: Pick<AppDeps, "compensation"> & { readonly log?: AppDeps["log"] | undefined },
  tree: ExecutionTree,
  why: string,
): "missing" => {
  deps.log?.warn(
    "execution.held-stop-unknown",
    `cannot verify held-stop state for execution ${tree.rootExecutionId} (${why}); not undoing`,
    { executionId: tree.rootExecutionId, tenantId: tree.tenantId },
  );
  return "missing";
};

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

async function checkHeldStop(
  read: () => Promise<boolean>,
  deps: Pick<AppDeps, "compensation"> & { readonly log?: AppDeps["log"] | undefined },
  tree: ExecutionTree,
): Promise<HeldStopStatus> {
  try {
    return (await read()) ? "stopped" : "clear";
  } catch (error) {
    return warnMissing(deps, tree, errorText(error));
  }
}

/**
 * Asks whether a stop of a held tree was accepted for `tree` (#1852).
 *
 * Reads the tree's fence row (`markedOf(tree).isHeldStop`) through `lease.undoMarksOf` when a
 * lease is present, failing closed (`"missing"`) when reading fails.
 */
export async function heldStopStatusOf(
  deps: Pick<AppDeps, "compensation"> & { readonly log?: AppDeps["log"] | undefined },
  tree: ExecutionTree,
  lease?: FrameLease,
): Promise<HeldStopStatus> {
  if (lease?.undoMarksOf !== undefined) {
    const read = lease.undoMarksOf.bind(lease);
    return checkHeldStop(async () => (await read(tree)).isHeldStop === true, deps, tree);
  }
  const trees = deps.compensation?.trees;
  if (trees === undefined) return warnMissing(deps, tree, "tree store is absent");
  return checkHeldStop(
    async () => (await trees.findByIdInTree(tree, HELD_STOP_KEY)) !== undefined,
    deps,
    tree,
  );
}
