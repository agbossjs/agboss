import { ComponentKind } from "../../runtime/records.js";
import { ambiguousPairOf } from "../../../dto/ambiguity.js";
import { violation, type RuleViolation } from "../../../graph/rule-error.js";
import { dtoLabel } from "../labels.js";
import type { AnalysisContext } from "./context.js";

/**
 * An `@Action` whose `output` is `oneOf(A, B, …)` or `listOf(A, B, …)` returns plain objects: the
 * runtime tells the class of each by its strict schema (no undeclared field). Two classes one value
 * could satisfy would make that a guess → `[dto.ambiguous-one-of]` (#1288).
 */

export function dtoOneOfRules(context: AnalysisContext): readonly RuleViolation[] {
  return [...context.graph.nodes.values()].flatMap((node) => {
    const { declaration } = node;
    if (declaration.kind !== ComponentKind.Action) return [];
    const { output } = declaration.options;
    if (output === undefined || typeof output === "function") return [];
    const pair = ambiguousPairOf(output.variants);
    if (pair === undefined) return [];
    const first = dtoLabel(pair[0]);
    const second = dtoLabel(pair[1]);
    const message =
      `${node.name}: ${first} and ${second} are not distinguishable by their fields — one plain value ` +
      "could be either; give them a field the other lacks (a kind field), or return one class";
    return [violation("dto.ambiguous-one-of", message, [node.name])];
  });
}
