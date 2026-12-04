import type { NodesClosure } from "../../analysis/closure-types.js";
import { isFrameworkLine } from "./framework-names.js";
import { deferOf, type DeferRun } from "./types.js";

/**
 * Why a closure is outside the declarative subset (#1467, Decision 125): what the walk refused (a node the grammar does not
 * accept, a resolution the runtime may not share), and every module the code takes something from that is not the framework's own
 * pure helpers. A third-party package, a Node built-in, a client of a file or a server: what they do is not in the text of the
 * closure, so the item is not vouched for here.
 */
export function unvouchedOf(
  closure: Pick<NodesClosure, "reasons" | "externals">,
): readonly string[] {
  return [
    ...closure.reasons,
    ...closure.externals
      .filter((line) => !isFrameworkLine(line))
      .map((line) => `import ${line}: a module that is not the framework's pure helpers`),
  ];
}

/** Defers `itemId` for every reason its closure is outside the subset. */
export const deferUnvouched = (
  run: DeferRun,
  itemId: string,
  closure: Pick<NodesClosure, "reasons" | "externals">,
): void => {
  deferOf(run, itemId, unvouchedOf(closure));
};
