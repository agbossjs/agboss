import { ForkError } from "../core/error-families/fork-errors.js";
import { componentOf } from "../components/metadata.js";
import type { FlowEdge } from "../flow/analyse/flow-graph.js";
import type { NodeExits, RuntimeGraph, RuntimeNode } from "../flow/runtime/graph-model.js";
import { ComponentKind } from "../flow/runtime/records.js";
import type { GraphDeps } from "../graph/deps.js";
import type { ForkEffect } from "./fork-types.js";

/**
 * What a fork can do outside from its step on (#1621), read from the graph before anything runs. A fork is a new execution: a
 * write that repeats under a step's own key is made again, and the program does not say which keys an `"idempotent"` step
 * uses. So each write that can be reached is listed, and a live fork names every one: nothing is done twice unseen.
 */

type Deps = Pick<GraphDeps<string>, "graph" | "childDepsOf">;

const edgesOf = (exits: NodeExits): readonly FlowEdge[] => [
  ...(exits.next === undefined ? [] : [exits.next]),
  ...exits.cases.values(),
  ...exits.routes.values(),
  ...exits.errors,
];

/** Where a node leads: its exits, and what a launch from it runs and continues to. */
function nextOf({ nodes, launches }: RuntimeGraph, nodeId: string): readonly string[] {
  const exits = nodes.get(nodeId)?.exits;
  const launched = launches
    .filter(({ launch }) => launch.launcher === nodeId)
    .flatMap(({ launch, join, groups, joinErrors }) => [
      ...launch.branches.map((branch) => branch.node),
      join.to,
      ...groups.map((group) => group.edge.to),
      ...joinErrors.map((edge) => edge.to),
    ]);
  return [...(exits === undefined ? [] : edgesOf(exits).map((edge) => edge.to)), ...launched];
}

/** Every node a run that enters at `from` can visit, themselves included. */
export function reachableNodes(
  graph: RuntimeGraph,
  from: readonly string[],
): readonly RuntimeNode[] {
  const seen = new Set(from);
  for (const id of seen) for (const next of nextOf(graph, id)) seen.add(next);
  return [...seen].flatMap((id) => graph.nodes.get(id) ?? []);
}

/** The writes of one node; a child workflow's are those of all it can visit. */
function effectsOfNode(deps: Deps, node: RuntimeNode, above: readonly unknown[]): ForkEffect[] {
  const { declaration, id } = node;
  if (declaration.kind === ComponentKind.Action) {
    const { effect } = declaration.options;
    return effect === "read-only" ? [] : [{ id, kind: "action", effect }];
  }
  if (declaration.kind === ComponentKind.Agent)
    // Stryker disable next-line ArrayDeclaration: componentOf("Stryker was here") is undefined, so it maps to []
    return (declaration.options.tools ?? []).flatMap((tool) => {
      const component = componentOf(tool);
      if (component?.kind !== "tool" || component.meta.effect === "read-only") return [];
      const { name, effect } = component.meta;
      return [{ id: `${id}.${name}`, kind: "tool" as const, effect }];
    });
  if (declaration.kind !== ComponentKind.Workflow || above.includes(node.component)) return [];
  const child = node.component === deps.graph.type ? deps : deps.childDepsOf?.(node.component);
  if (child === undefined) return [{ id, kind: "action", effect: undefined }];
  const within = effectsFrom(child, child.graph.starts, [...above, node.component]);
  return within.map((one) => ({ ...one, id: `${id}/${one.id}` }));
}

function effectsFrom(deps: Deps, from: readonly string[], above: readonly unknown[]): ForkEffect[] {
  return reachableNodes(deps.graph, from).flatMap((node) => effectsOfNode(deps, node, above));
}

/** Every write a fork that starts at `nodeId` can reach, in the order the graph leads to it. */
export const effectsOfFork = (deps: Deps, nodeId: string): readonly ForkEffect[] =>
  effectsFrom(deps, [nodeId], [deps.graph.type]);

/** Refuses a live fork whose caller has not named exactly the effects it can reach. */
export function assertAcknowledged(
  effects: readonly ForkEffect[],
  acknowledged: readonly string[] = [],
): void {
  const reached = new Set(effects.map((one) => one.id));
  const named = new Set(acknowledged);
  const missing = [...reached].filter((id) => !named.has(id));
  const unknown = [...named].filter((id) => !reached.has(id));
  if (missing.length > 0 || unknown.length > 0)
    throw new ForkError.UnacknowledgedEffects({ effects: missing, unknown });
}
