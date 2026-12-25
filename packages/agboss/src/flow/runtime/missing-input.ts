import { isHeldOtherwiseSorted } from "../../core/order.js";
import type { ResolvedField } from "../analyse/fields.js";
import { slotOfWrite } from "../analyse/scope.js";
import type { RuntimeGraph } from "./graph-model.js";
import { RequiredInputMissingError } from "./hold-errors.js";
import type { ScopeRecords } from "./records.js";

/**
 * The nodes the analysis expected to write `slot`: the producers of a required field that has no value.
 * Read from the edges of the graph; none when no edge writes it (a start's own fields).
 */
export function expectedProducersOf(
  graph: Pick<RuntimeGraph, "nodes">,
  slot: ResolvedField["slot"],
): readonly string[] {
  const producers = new Set<string>();
  for (const node of graph.nodes.values()) {
    const { next, cases, routes, errors } = node.exits;
    const edges = [
      ...(next === undefined ? [] : [next]),
      ...cases.values(),
      ...routes.values(),
      ...errors,
    ];
    for (const edge of edges)
      if (edge.writes.some((write) => slotOfWrite(write) === slot)) producers.add(node.id);
  }
  return [...producers].sort();
}

/** Whether the scope holds the value of `slot` under a name another locale sorted, and none under its own. */
export const isStoredOtherwise = (scope: ScopeRecords, slot: ResolvedField["slot"]): boolean =>
  scope[slot] === undefined && isHeldOtherwiseSorted(Object.keys(scope), slot);

/** The hold of a node whose input `field` has no value it can read; it names the producers the analysis expected, never a value. */
export const missingInputOf = (
  graph: Pick<RuntimeGraph, "nodes">,
  node: { readonly id?: string },
  { name, slot }: ResolvedField,
  scope: ScopeRecords,
): RequiredInputMissingError =>
  new RequiredInputMissingError({
    node: node.id ?? "(unnamed)",
    field: name,
    producers: expectedProducersOf(graph, slot),
    isStoredOtherwise: isStoredOtherwise(scope, slot),
  });
