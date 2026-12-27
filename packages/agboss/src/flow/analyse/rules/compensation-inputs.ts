import { definedOf } from "../../../infrastructure/clock.js";
import { violation, type RuleViolation } from "../../../graph/rule-error.js";
import type { InputFieldShape } from "../../decorators/declaration.js";
import { Wrapper } from "../../dto-wrappers.js";
import type { ComponentName } from "../../registry.js";
import { undoOf as undoOfClass } from "../compensation.js";
import { statesOf, witnessPath } from "../dataflow.js";
import { derivedWrites } from "../derived-writes.js";
import { EdgeKind, type FlowEdge, type FlowNode } from "../flow-graph.js";
import { shapeLabel } from "../labels.js";
import { stepOf } from "../launches.js";
import { slotOf, slotOfField, SlotStatus, type AbstractScope } from "../scope.js";
import type { AnalysisContext } from "./context.js";

/**
 * `[action.invalid-compensator-input]` (#339, #1927): the undo of an action reads only what the
 * path holds right after the action — what reached it and what it returned, on every path. For a
 * branch of a launch that is the scope the launch gave it and its own return, never a sibling
 * branch's output or the join's. A value that may be missing after a failed join
 * (`SlotStatus.Maybe`) is missing for a required undo input on both ordinary steps and branches.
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
  node: FlowNode,
  isBranch: boolean,
): readonly { readonly scope: AbstractScope; readonly path: readonly ComponentName[] }[] {
  const edges = context.graph.edges.filter(
    (edge) => edge.from === node.name && AFTER_THE_ACTION.has(edge.kind),
  );
  // A branch leaves by no edge of its own: step its own writes over each scope that reached it.
  const leaving: readonly FlowEdge[] = isBranch
    ? [
        ...edges,
        { from: node.name, to: node.name, kind: EdgeKind.Next, writes: derivedWrites(node) },
      ]
    : edges;
  return statesOf(context.dataflow, node.name).flatMap((state) => {
    const path = witnessPath(context.dataflow, { node: node.name, key: state.key });
    return leaving.flatMap((edge) =>
      stepOf(edge, state.scope, context.dataflow.provenance).map((step) => ({
        scope: step.scope,
        path,
      })),
    );
  });
}

function missingMessage(
  node: FlowNode,
  undoName: string,
  field: string,
  shape: InputFieldShape,
  missing: { readonly path: readonly ComponentName[]; readonly status: SlotStatus },
  isBranch: boolean,
): string {
  const label = shapeLabel(shape);
  const path = missing.path.join(" → ");
  const header = `${node.name}: compensateWith ${undoName} reads ${undoName}.${field} (${label})`;
  if (missing.status === SlotStatus.Maybe) {
    // Stryker disable next-line ConditionalExpression: equivalent: a non-object InputFieldShape is a DtoClass function whose .kind is never Wrapper.History
    const isHistory = typeof shape === "object" && shape.kind === Wrapper.History;
    const remedy = isHistory
      ? `declare optional(${shapeLabel(shape.dto)}) on ${undoName}.${field} instead of ${label}`
      : `declare optional(${label}) on ${undoName}.${field}`;
    const place = isBranch ? `the launch branch ${node.name}` : node.name;
    const branchNote = isBranch
      ? " — a launch branch also sees nothing from its sibling branches or the join"
      : "";
    return (
      `${header}, which may be missing at ${place} after a failed join (${path}) ` +
      `— ${remedy}${branchNote}`
    );
  }
  if (isBranch) {
    return (
      `${header}, which is not on the path right after the launch branch ${node.name} (${path}) ` +
      "— an undo of a branch reads only what the launch gave it and what it returned; " +
      "the outputs of its sibling branches and the join are not there yet"
    );
  }
  return (
    `${header}, which is not on the path right after ${node.name} (${path}) ` +
    "— an undo reads only what reached the action or what it returned"
  );
}

/** `[action.invalid-compensator-input]`: a required field of the undo with no value right after. */
export function inputRules(context: AnalysisContext, node: FlowNode): readonly RuleViolation[] {
  // only an undoable action's input is read
  const { compensator: undo } = definedOf(
    undoOfClass(node.component),
    // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
    "an undoable action has an undo",
  );
  const isBranch = context.graph.edges.some(
    (edge) => edge.to === node.name && edge.kind === EdgeKind.Launch,
  );
  const scopes = scopesAfter(context, node, isBranch);
  return Object.entries(undo.options.input ?? {}).flatMap(([field, shape]) => {
    const slot = slotOfField(shape);
    if (!slot.isRequired) return [];
    const missing = scopes.find(({ scope }) => {
      const state = slotOf(scope, slot.slot);
      return (
        state.status === SlotStatus.Absent ||
        state.status === SlotStatus.Maybe ||
        (slot.history !== undefined && state.status === SlotStatus.Outdated)
      );
    });
    if (missing === undefined) return [];
    const status = slotOf(missing.scope, slot.slot).status;
    const message = missingMessage(
      node,
      undo.options.name,
      field,
      shape,
      { path: missing.path, status },
      isBranch,
    );
    return [violation("action.invalid-compensator-input", message, [node.name, undo.options.name])];
  });
}
