import type {
  CoverageInput,
  CoverageSuite,
  EvalCoverageReport,
  GraphNode,
  GraphWorkflow,
} from "./model.js";

/** The graph of the application and the suites that exercise its nodes (#867). */

/** A workflow and every child workflow it reaches, transitively (a cycle is walked once). */
export function reachableWorkflows(
  workflows: readonly GraphWorkflow[],
  name: string,
): ReadonlySet<string> {
  const seen = new Set<string>();
  const queue = [name];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (seen.has(next)) continue;
    seen.add(next);
    queue.push(...(workflows.find((one) => one.name === next)?.children ?? []));
  }
  return seen;
}

/**
 * Whether a suite exercises a node: it targets it, or its start opens a workflow the node is in or a child workflow
 * that workflow reaches (#867, decision 130). `reach` is `reachableWorkflows` of the suite's workflow.
 */
export const declares = (
  suite: CoverageSuite,
  name: string,
  entry: GraphNodeEntry,
  reach: (workflow: string) => ReadonlySet<string>,
): boolean =>
  suite.target === undefined
    ? suite.workflow !== undefined &&
      entry.workflows.some((one) => reach(suite.workflow ?? "").has(one))
    : suite.target === name;

/** The nodes a suite exercises. */
export const nodesOfSuite = (
  suite: CoverageSuite,
  graph: ReadonlyMap<string, GraphNodeEntry>,
  reach: (workflow: string) => ReadonlySet<string>,
): readonly string[] =>
  [...graph].filter(([name, entry]) => declares(suite, name, entry, reach)).map(([name]) => name);

export interface GraphNodeEntry {
  readonly node: GraphNode;
  readonly workflows: readonly string[];
}

/** The graph's nodes by name: a node several workflows share is one. */
export function graphOf(input: CoverageInput): ReadonlyMap<string, GraphNodeEntry> {
  const entries = new Map<string, GraphNodeEntry>();
  for (const workflow of input.workflows)
    for (const node of workflow.nodes) {
      const found = entries.get(node.name);
      entries.set(node.name, {
        node: found?.node ?? node,
        workflows: [...(found?.workflows ?? []), workflow.name],
      });
    }
  return entries;
}

/** The suites a selection names, and the nodes it asks about. */
export function selectedOf(
  input: CoverageInput,
  selection: EvalCoverageReport["selection"],
  graph: ReadonlyMap<string, GraphNodeEntry>,
): { readonly suites: readonly CoverageSuite[]; readonly nodes: ReadonlySet<string> } {
  const reach = reachOf(input);
  if (selection.mode === "suite") {
    const suites = input.suites.filter((one) => one.name === selection.name);
    return { suites, nodes: new Set(suites.flatMap((one) => nodesOfSuite(one, graph, reach))) };
  }
  if (selection.mode === "workflow") {
    const within = reach(selection.name ?? "");
    const nodes = new Set(
      [...graph]
        .filter(([, entry]) => entry.workflows.some((one) => within.has(one)))
        .map(([name]) => name),
    );
    const suites = input.suites.filter(
      (one) =>
        one.workflow === selection.name || (one.target !== undefined && nodes.has(one.target)),
    );
    return { suites, nodes };
  }
  return { suites: input.suites, nodes: new Set(graph.keys()) };
}

/** `reachableWorkflows` over the input's graph, each answer kept. */
export function reachOf(input: CoverageInput): (workflow: string) => ReadonlySet<string> {
  const known = new Map<string, ReadonlySet<string>>();
  return (workflow) => {
    const found = known.get(workflow) ?? reachableWorkflows(input.workflows, workflow);
    known.set(workflow, found);
    return found;
  };
}
