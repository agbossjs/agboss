import { definedOf } from "../../../infrastructure/clock.js";
import { violation, type RuleViolation } from "../../../graph/rule-error.js";
import type { ComponentName } from "../../registry.js";
import { undoOf as undoOfClass } from "../compensation.js";
import { statesOf, witnessPath } from "../dataflow.js";
import { EdgeKind, type FlowNode } from "../flow-graph.js";
import { shapeLabel } from "../labels.js";
import { stepOf } from "../launches.js";
import { slotOf, slotOfField, SlotStatus, type AbstractScope } from "../scope.js";
import type { AnalysisContext } from "./context.js";

/**
 * `[action.invalid-compensator-input]` (#339): the undo of an action reads only what the path holds right after the
 * action — what reached it and what it returned, on every path.
 */

/** The edges whose scope is the one right after the action: it succeeded, nothing joined yet. */
const AFTER_THE_ACTION: ReadonlySet<EdgeKind> = new Set([
  EdgeKind.Next,
  EdgeKind.Case,
  EdgeKind.Route,
  EdgeKind.Launch,
]);

/** Every scope right after `node`, with the path that reached it. */
function scopesAfter(
  context: AnalysisContext,
  node: ComponentName,
): readonly { readonly scope: AbstractScope; readonly path: readonly ComponentName[] }[] {
  const edges = context.graph.edges.filter(
    (edge) => edge.from === node && AFTER_THE_ACTION.has(edge.kind),
  );
  return statesOf(context.dataflow, node).flatMap((state) => {
    const path = witnessPath(context.dataflow, { node, key: state.key });
    return edges.flatMap((edge) =>
      stepOf(edge, state.scope, context.dataflow.provenance).map((step) => ({
        scope: step.scope,
        path,
      })),
    );
  });
}

/** `[action.invalid-compensator-input]`: a required field of the undo with no value right after. */
export function inputRules(context: AnalysisContext, node: FlowNode): readonly RuleViolation[] {
  // only an undoable action's input is read
  const { compensator: undo } = definedOf(
    undoOfClass(node.component),
    // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
    "an undoable action has an undo",
  );
  const scopes = scopesAfter(context, node.name);
  return Object.entries(undo.options.input ?? {}).flatMap(([field, shape]) => {
    const slot = slotOfField(shape);
    if (!slot.isRequired) return [];
    const missing = scopes.find(({ scope }) => {
      const state = slotOf(scope, slot.slot);
      return (
        state.status === SlotStatus.Absent ||
        (slot.history !== undefined && state.status === SlotStatus.Outdated)
      );
    });
    if (missing === undefined) return [];
    const message =
      `${node.name}: compensateWith ${undo.options.name} reads ${undo.options.name}.${field} ` +
      `(${shapeLabel(shape)}), which is not on the path right after ${node.name} ` +
      `(${missing.path.join(" → ")}) — an undo reads only what reached the action or what it returned`;
    return [violation("action.invalid-compensator-input", message, [node.name, undo.options.name])];
  });
}
