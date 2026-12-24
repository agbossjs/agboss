import { answeredRootGateOf, type RootGateParts } from "./root-build-gate.js";
import type { ExecutionRequest } from "./run-events.js";
import type { TreeMoveParts, TreeMoves } from "./tree-move-types.js";
import { treeMovesOf } from "./tree-moves.js";

/** The tree moves of a workflow's app: a resume that recorded its answer unjudged asks the build's check under the lease (#1925). */
export const gatedMovesOf = (
  parts: TreeMoveParts,
  gate: RootGateParts,
  admit: <T>(request: ExecutionRequest, checks: () => Promise<T>) => Promise<T>,
): TreeMoves => treeMovesOf({ ...parts, admitAnswered: answeredRootGateOf(gate, admit) });
