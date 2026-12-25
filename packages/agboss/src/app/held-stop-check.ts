import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { AppDeps } from "./app-deps.js";
import { HELD_STOP_KEY } from "./interrupt-requests.js";

/** Result of checking whether a held tree accepted an `app.stop` (#1852). */
export type HeldStopStatus = "clear" | "stopped" | "missing";

/**
 * Asks whether a stop of a held tree was accepted for `tree` (#1852).
 *
 * Isolated behind this single function so joining `fix/stop-keeps-finished`
 * (`markedOf(tree).isHeldStop`) changes one line in the body below.
 *
 * Fails closed: when the tree store is absent or reading the row fails, returns `"missing"`
 * so callers do not undo and instead report what was left open.
 */
export async function heldStopStatusOf(
  deps: Pick<AppDeps, "compensation"> & { readonly log?: AppDeps["log"] | undefined },
  tree: ExecutionTree,
): Promise<HeldStopStatus> {
  const trees = deps.compensation?.trees;
  if (trees === undefined) {
    deps.log?.warn(
      "execution.held-stop-unknown",
      `cannot verify held-stop state for execution ${tree.rootExecutionId}: tree store is absent; not undoing`,
      { executionId: tree.rootExecutionId, tenantId: tree.tenantId },
    );
    return "missing";
  }
  try {
    // Join point for fix/stop-keeps-finished: replace this lookup with `markedOf(tree).isHeldStop`.
    const row = await trees.findByIdInTree(tree, HELD_STOP_KEY);
    return row !== undefined ? "stopped" : "clear";
  } catch (error) {
    deps.log?.warn(
      "execution.held-stop-unknown",
      `cannot verify held-stop state for execution ${tree.rootExecutionId} (${error instanceof Error ? error.message : String(error)}); not undoing`,
      { executionId: tree.rootExecutionId, tenantId: tree.tenantId },
    );
    return "missing";
  }
}
