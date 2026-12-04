import { violation, type RuleViolation } from "../../../graph/rule-error.js";
import type { PathSource } from "../../ast.js";
import { definedOf } from "../../../infrastructure/clock.js";
import { pathLabel } from "../labels.js";
import type { Placement } from "../walked-flow.js";
import type { AnalysisContext } from "./context.js";

/**
 * `[flow.path-too-deep]` (#272 AC10): nesting is counted inside each path, reset at every path start;
 * each `toOneOf` branch, `onRoute` route and `onError` side path is one level. More levels than
 * `executionLimits.maxPathDepth` (4) is a warning — an error under `language: { warnings: error }`. One per path, at its
 * deepest node (the deepest, then the first by name: the same whatever the order of branches).
 */

/** The default of `executionLimits.maxPathDepth`. */
export const DEFAULT_MAX_PATH_DEPTH = 4;

/** The deepest first, at equal depth the first by name: the same whatever the order the nodes come in. */
const deepestFirst = (first: Placement, second: Placement): number =>
  second.depth - first.depth || first.node.localeCompare(second.node, "en");

export function depthRules(context: AnalysisContext): readonly RuleViolation[] {
  const limit = context.workflow.executionLimits?.maxPathDepth ?? DEFAULT_MAX_PATH_DEPTH;
  const byPath = new Map<PathSource, Placement[]>();
  for (const placement of context.walked.placements)
    byPath.set(placement.path, [...(byPath.get(placement.path) ?? []), placement]);
  const deepest = [...byPath.values()].map((placements) =>
    definedOf(
      placements.sort(deepestFirst)[0],
      // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
      "a path has the placement that made it",
    ),
  );
  return deepest
    .filter((placement) => placement.depth > limit)
    .map((placement) => {
      const message =
        `${context.workflow.name}: the path ${pathLabel(placement.path)} nests ${String(placement.depth)} ` +
        `levels at ${placement.node} (limit ${String(limit)}) — move the branch into a child ` +
        "workflow (agboss generate workflow …)";
      return violation("flow.path-too-deep", message, [placement.node]);
    });
}
