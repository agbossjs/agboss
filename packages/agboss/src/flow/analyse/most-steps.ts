import { ComponentKind } from "../runtime/records.js";
import type { ComponentName } from "../registry.js";
import {
  EdgeKind,
  itemBoundOf,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
} from "./flow-graph.js";

/**
 * The longest path of an execution, each node weighed: in steps (`weightOf`: what a visit counts toward
 * `maxSteps`, #1278, D8), or in milliseconds and tokens for the worst case in time and tokens (#1462,
 * `worst-bounds.ts`). A cycle, or a per-item launch without `maxItems`, has no longest path: `undefined`.
 */

/** What one visit of a node weighs: steps for `weightOf`, or milliseconds or tokens for the worst case in time and tokens (#1462). */
export type NodeWeight = (node: FlowNode | undefined) => number;

/**
 * What a node's visit counts toward `maxSteps` (#1278, D8): an agent, a router, an action and an
 * external task are 1; a start, a finish and a child workflow (it counts its own) are 0. At run
 * time an action that undoes or reacts to a limit on a side path is exempt (`isBudgeted`); the
 * analysis counts it, so a hand-set bound is never read lower than a run can need.
 */
export const weightOf: NodeWeight = (node) =>
  node?.kind === ComponentKind.Agent ||
  node?.kind === ComponentKind.Router ||
  node?.kind === ComponentKind.Action ||
  node?.kind === ComponentKind.ExternalTask
    ? 1
    : 0;

/**
 * The most steps a join's branches can take (#273): every copy, a per-item launch `maxItems` times;
 * undefined for a per-item launch without `maxItems`. The join-error side path counts too (#1456, Decision 98):
 * before the handler runs every branch may have run, so the upper bound takes them (the lower bound,
 * `alwaysRunning` in `steps.ts`, does not: a fail-fast join can end before the branches finish). The worst case in
 * seconds and tokens reads this one weight-by-weight (#1462).
 */
export function mostRunning(
  graph: FlowGraph,
  edge: FlowEdge,
  weight: NodeWeight = weightOf,
): number | undefined {
  const launch =
    edge.kind === EdgeKind.Join || edge.kind === EdgeKind.JoinError ? edge.launch : undefined;
  if (launch === undefined) return 0;
  const width = launch.items === undefined ? 1 : itemBoundOf(launch);
  if (width === undefined) return undefined;
  return launch.branches.reduce(
    (total, branch) => total + branch.copies * width * weight(graph.nodes.get(branch.node)),
    0,
  );
}

/** The longest weighted path from `node` to a finish; undefined on a cycle or an unbounded launch. */
export function longest(
  graph: FlowGraph,
  node: ComponentName,
  onPath: ReadonlySet<ComponentName>,
  memo: Map<ComponentName, number | undefined>,
  weight: NodeWeight,
): number | undefined {
  if (onPath.has(node)) return undefined;
  if (memo.has(node)) return memo.get(node);
  const next = new Set([...onPath, node]);
  let most = 0;
  for (const edge of graph.edges) {
    if (edge.from !== node || edge.kind === EdgeKind.Launch) continue;
    const after = longest(graph, edge.to, next, memo, weight);
    const branches = mostRunning(graph, edge, weight);
    if (after === undefined || branches === undefined) return undefined;
    most = Math.max(most, after + branches);
  }
  const total = most + weight(graph.nodes.get(node));
  memo.set(node, total);
  return total;
}

/** The most steps of an execution from `start`: undefined when a cycle (or an unbounded launch) bounds it. */
export const mostStepsFrom = (
  graph: FlowGraph,
  start: ComponentName,
  weight: NodeWeight = weightOf,
): number | undefined => longest(graph, start, new Set(), new Map(), weight);
