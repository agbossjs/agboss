import type { CoverageInput, CoverageSuite, EvalCoverageReport, GraphNode } from "./model.js";

/** The graph of the application and the suites that exercise its nodes (#867). */

/** Whether a suite exercises a node: it targets it, or its start opens a workflow the node is in. */
export const declares = (suite: CoverageSuite, name: string, entry: GraphNodeEntry): boolean =>
  suite.target === undefined
    ? suite.workflow !== undefined && entry.workflows.includes(suite.workflow)
    : suite.target === name;

/** The nodes a suite exercises. */
export const nodesOfSuite = (
  suite: CoverageSuite,
  graph: ReadonlyMap<string, GraphNodeEntry>,
): readonly string[] =>
  [...graph].filter(([name, entry]) => declares(suite, name, entry)).map(([name]) => name);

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
  if (selection.mode === "suite") {
    const suites = input.suites.filter((one) => one.name === selection.name);
    return { suites, nodes: new Set(suites.flatMap((one) => nodesOfSuite(one, graph))) };
  }
  if (selection.mode === "workflow") {
    const nodes = new Set(
      [...graph]
        .filter(([, entry]) => entry.workflows.includes(selection.name ?? ""))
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
