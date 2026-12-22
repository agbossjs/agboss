import type { AssembledWorkflow } from "@agboss/core/internal";

/**
 * The Path scope of one node as data (#1625): the slots every path into the node leaves in scope, read from the
 * compiler's data-flow analysis of the workflow. A slot is `current` when every path holds a current value, `outdated`
 * when every path holds an outdated one and `maybe` otherwise (a path with no value, or a value a path may hold).
 */

export interface ScopeSlot {
  readonly slot: string;
  readonly status: "current" | "maybe" | "outdated";
  readonly producers: readonly string[];
  readonly builtFrom: readonly string[];
}

/** How messages name a slot: `list:CritiqueDto` is `listOf(CritiqueDto)`. */
const labelOf = (slot: string): string =>
  slot.startsWith("list:") ? `listOf(${slot.slice("list:".length)})` : slot;

const union = (lists: readonly (readonly string[])[]): readonly string[] =>
  [...new Set(lists.flat())].sort();

/** The one status a slot has over every path that reaches the node. */
function statusOf(statuses: readonly string[], everywhere: boolean): ScopeSlot["status"] {
  const same = new Set(statuses);
  if (!everywhere || same.size !== 1) return "maybe";
  return statuses[0] === "current" || statuses[0] === "outdated" ? statuses[0] : "maybe";
}

/** The slots in scope when `node` of the workflow starts, over every path that reaches it; none for an unreached node. */
export function incomingScopeOf(workflow: AssembledWorkflow, node: string): readonly ScopeSlot[] {
  const { scopes } = workflow.graph.analysis.dataflow;
  const reached = [
    ...(scopes.get(node as Parameters<typeof scopes.get>[0])?.states.values() ?? []),
  ];
  const slots = [...new Set(reached.flatMap((state) => [...state.scope.keys()]))].sort();
  return slots.flatMap((slot): ScopeSlot[] => {
    const held = reached.flatMap((state) => state.scope.get(slot) ?? []);
    const statuses = held
      .map((one) => one.status as string)
      .filter((status) => status !== "absent");
    if (statuses.length === 0) return [];
    return [
      {
        slot: labelOf(slot),
        status: statusOf(statuses, held.length === reached.length),
        producers: union(held.map((one) => one.producers as readonly string[])),
        builtFrom: union(held.map((one) => one.builtFrom.map((from) => labelOf(from)))),
      },
    ];
  });
}
