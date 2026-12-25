import type { OnHoldLift } from "../flow/runtime/compensation/unknown-effects-text.js";
import type { UnknownEffectsAt } from "../flow/runtime/compensation/unknown-effects.js";
import { isUnwinding } from "../flow/runtime/compensation/unwinding-marks.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import { CANCEL_REQUEST_KEY } from "./interrupt-requests.js";

/** What a lift of the tree does (`HeldExecution.onLift`): a cancel or an undo under way is finished, and the tree ends. */
export async function onLiftOf(
  { trees }: Pick<UnknownEffectsAt, "trees">,
  tree: ExecutionTree,
): Promise<OnHoldLift> {
  if (await isUnwinding(trees, tree)) return "ends";
  const cancel = await trees.findByIdInTree(tree, CANCEL_REQUEST_KEY);
  return cancel === undefined ? "continues" : "ends";
}
