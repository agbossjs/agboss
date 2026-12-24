import { EdgeKind, type FlowEdge } from "../../flow/analyse/flow-graph.js";
import { defined } from "../defined.js";
import type { FuzzRng } from "../fuzz/fuzz-rng.js";
import type { NodeOrder } from "../fuzz/path-director.js";

/**
 * The way a crash-recovery run with no script of its own takes through a workflow (#1625): at every agent and model
 * router one way on, picked by the seed — never an error path. The pick depends on the node alone, not on how often it
 * was asked: the instance that takes a tree over asks again and must get the clean run's answer. A way that leaves
 * every loop is taken first, else the one nearest to a finish, so the run ends.
 */

/** The edges a run goes on by when no step fails; a launched branch (`Launch`) ends at its join, not at a finish. */
const FORWARD: ReadonlySet<EdgeKind> = new Set([
  EdgeKind.Next,
  EdgeKind.Case,
  EdgeKind.Route,
  EdgeKind.Join,
]);

/** The edges a model's own answer chooses among. */
const isChoice = (edge: FlowEdge): boolean =>
  edge.kind === EdgeKind.Case || edge.kind === EdgeKind.Route;

/** How many edges each node is from the nearest end of the flow; none for a node no end is reached from. */
function distancesOf(edges: readonly FlowEdge[]): ReadonlyMap<string, number> {
  const goesOn = new Set(edges.map((edge) => edge.from));
  const ends = edges.map((edge) => edge.to).filter((node) => !goesOn.has(node));
  const distances = new Map(ends.map((node) => [node, 0]));
  // a Map's iteration meets the entries added on the way: breadth first, each node once, at its shortest distance
  for (const [node, distance] of distances)
    for (const edge of edges)
      if (edge.to === node && !distances.has(edge.from)) distances.set(edge.from, distance + 1);
  return distances;
}

/** Whether `to` is reached from `from` by any number of edges. */
function reaches(edges: readonly FlowEdge[], from: string, to: string): boolean {
  const seen = new Set([from]);
  for (const node of seen) for (const edge of edges) if (edge.from === node) seen.add(edge.to);
  return seen.has(to);
}

/** The ways that leave every loop through `nodeId`, else the ones nearest to an end. */
function endingWays(
  edges: readonly FlowEdge[],
  nodeId: string,
  ways: readonly FlowEdge[],
): readonly FlowEdge[] {
  const leaving = ways.filter((way) => !reaches(edges, way.to, nodeId));
  if (leaving.length > 0) return leaving;
  const distances = distancesOf(edges);
  const distanceOf = (way: FlowEdge): number => distances.get(way.to) ?? Number.POSITIVE_INFINITY;
  const nearest = Math.min(...ways.map(distanceOf));
  return ways.filter((way) => distanceOf(way) === nearest);
}

/** What `nodeId` is asked to answer in the flow of `flowEdges`: the route or the `oneOf` variant of its way on; any value when it chooses none. */
export function scenarioOrder(
  flowEdges: readonly FlowEdge[],
  nodeId: string,
  rng: FuzzRng,
): NodeOrder {
  const edges = flowEdges.filter((edge) => FORWARD.has(edge.kind));
  const ways = edges.filter((edge) => edge.from === nodeId && isChoice(edge));
  if (ways.length === 0) return { kind: "give" };
  const way = rng.pick(endingWays(edges, nodeId, ways));
  return way.kind === EdgeKind.Route
    ? { kind: "route", target: way.to }
    : { kind: "give", variant: defined(way.caseKey) };
}
