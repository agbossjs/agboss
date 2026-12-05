import { componentOf } from "../../components/metadata.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import type { RuntimeGraph } from "../../flow/runtime/graph-model.js";

/**
 * The tools of a workflow's agents whose declared `effect` is `read-only` (#1459), by name: the only tools a recorded step may
 * have run (decision 142). A tool of another effect, or one of a child workflow this graph does not list, is not in the set, so a
 * step that ran it fails closed — it is never replayed.
 */
export function readOnlyToolsOf(graph: RuntimeGraph): ReadonlySet<string> {
  const names = new Set<string>();
  for (const node of graph.nodes.values()) {
    if (node.declaration.kind !== ComponentKind.Agent) continue;
    node.declaration.options.tools?.forEach((tool) => {
      const component = componentOf(tool);
      if (component?.kind !== "tool") return;
      const { effect, name } = component.meta as { effect?: string; name: string };
      if (effect === "read-only") names.add(name);
    });
  }
  return names;
}
