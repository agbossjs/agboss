import type { GraphDeps } from "../../../graph/deps.js";
import { lazyLoad } from "../../../infrastructure/clock.js";
import type { RuntimeNode } from "../graph-model.js";
import type { NodeRunner } from "../node-runner.js";
import { isUndoTarget } from "./undo-target.js";

/**
 * An action's runner that looks first whether the action would undo another execution's work (#1621): only for a node that is
 * the undo action of a step this execution ran, on an `.onError` side path or anywhere else; any other action runs as it is.
 */
export const undoGuarded =
  (node: RuntimeNode, deps: GraphDeps<string>, runner: NodeRunner): NodeRunner =>
  async (state, config) => {
    if (!state.compensations.some((entry) => isUndoTarget(entry, node.id)))
      return runner(state, config);
    const { undoSkippedAt } = await lazyLoad(import("./skipped-undo.js"));
    return (await undoSkippedAt({ node, deps, state, config })) ?? runner(state, config);
  };
