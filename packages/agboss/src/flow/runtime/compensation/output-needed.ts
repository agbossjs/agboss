import { outputOf, EdgeKind, outgoingEdges, type FlowEdge } from "../../analyse/flow-graph.js";
import { slotOfWrite, writtenValue, type SlotKey } from "../../analyse/scope.js";
import type { ComponentName } from "../../registry.js";
import type { RuntimeGraph, RuntimeNode } from "../graph-model.js";
import { SkippedUndoOutputNeededError } from "../hold-errors.js";
import type { ScopeRecords } from "../records.js";

/**
 * Who needs what a skipped undo action would have given (#1621). The action did not run, and no value is made up for it: the
 * flow goes on only when no node it can reach requires the value. An optional field reads none — unless the scope still holds
 * an earlier value of the same class, which would pass for the undo's answer.
 */

/** Whether the edge puts a value of `slot` into the scope for certain. */
const writesSlot = (edge: FlowEdge, slot: SlotKey): boolean =>
  [...edge.writes, ...(edge.join?.values ?? [])].some(
    (write) => slotOfWrite(write) === slot && !writtenValue(write.shape).isOptional,
  );

/** The nodes reachable from `first` on a path that writes `slot` nowhere, and read it. */
function readersOf(
  graph: RuntimeGraph,
  first: ComponentName,
  slot: SlotKey,
  hasEarlier: boolean,
): readonly string[] {
  const edges = outgoingEdges(graph.analysis.graph);
  const readers: string[] = [];
  // Stryker disable next-line ArrayDeclaration: equivalent: seeding seen with first only avoids re-enqueuing first once on a cycle (readers already continue before traversing edges)
  const seen = new Set([first]);
  const queue = [first];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    // Stryker disable next-line ArrayDeclaration: equivalent: a string sentinel has no slot property matching any SlotKey
    const fields = graph.nodes.get(id)?.fields ?? [];
    if (fields.some((field) => field.slot === slot && (field.isRequired || hasEarlier))) {
      readers.push(id);
      continue;
    }
    for (const edge of edges.get(id) ?? []) {
      if (seen.has(edge.to) || writesSlot(edge, slot)) continue;
      seen.add(edge.to);
      queue.push(edge.to);
    }
  }
  return readers;
}

/** The nodes that need the action's value at once: a branch taken by its class, a launch over its items. */
const chosenByValue = (edges: readonly FlowEdge[]): readonly string[] =>
  edges
    .filter(({ kind, launch }) => kind === EdgeKind.Case || launch?.form === "for-each-item")
    .map((edge) => edge.to);

/** Every node that needs the value of `node`, whose action does not run. */
export function needingOutputOf(
  graph: RuntimeGraph,
  node: RuntimeNode,
  scope: ScopeRecords,
): readonly string[] {
  const own = graph.analysis.graph.nodes.get(node.id);
  if (own === undefined || outputOf(own) === undefined) return [];
  // a branch gives its value to the join of its launch
  if (graph.branchNodes.has(node.id))
    return graph.launches
      .filter((launch) => launch.launch.branches.some((branch) => branch.node === node.id))
      .map((launch) => launch.joinNodeId);
  const edges = (outgoingEdges(graph.analysis.graph).get(node.id) ?? []).filter(
    ({ kind }) => kind !== EdgeKind.Error,
  );
  const readers = edges.flatMap((edge) =>
    edge.writes.flatMap((write) => {
      const slot = slotOfWrite(write);
      return readersOf(graph, edge.to, slot, scope[slot] !== undefined);
    }),
  );
  return [...new Set([...chosenByValue(edges), ...readers])].sort();
}

/** Holds the tree when a node further on needs the value the skipped action would have given. */
export function assertOutputNotNeeded(
  graph: RuntimeGraph,
  node: RuntimeNode,
  scope: ScopeRecords,
): void {
  const needing = needingOutputOf(graph, node, scope);
  if (needing.length > 0) throw new SkippedUndoOutputNeededError({ undo: node.id, needing });
}
