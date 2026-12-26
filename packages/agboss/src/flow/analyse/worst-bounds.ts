import { byName } from "../../core/order.js";
import type { ComponentName } from "../registry.js";
import { reachableFrom, type FlowGraph, type FlowNode } from "./flow-graph.js";
import { mostStepsFrom } from "./steps.js";
import { boundedStepsFrom } from "./strongly-connected.js";

/**
 * The worst case of one start in time and in output tokens (#1462, decisions 30 and 42): the same
 * longest path as the worst case in steps, each visit weighed in milliseconds or in tokens instead of 1.
 * What one visit weighs is the assembly's to say (`VisitBoundOf`: an action by its timeout, an agent by
 * its model calls over their providers' bounds); here only the shape of the walk is known.
 *
 * Sound, not tight: parallel branches add up in time as they do in tokens (the longest of them is the
 * real wall time, so this is an upper bound); a cycle is counted at its `maxVisits`; a path the graph
 * leaves unbounded — a cycle no `maxVisits` stops, a per-item launch without `maxItems` — falls back to
 * the steps the execution may take (`maxSteps`) times its heaviest visit, since `maxSteps` stops it.
 */

/** What one visit of a node can take at most; zero for a node that does no work. */
export interface VisitBound {
  /** Wall-clock milliseconds. */
  readonly time: number;
  /** Output tokens, completion and reasoning together. */
  readonly tokens: number;
  /** Milliseconds its undo takes at most, when it is an undoable action: what a rollback sums (S6). */
  readonly rollback: number;
  /** How it is made: `12 model calls × 95 s`, `timeout 30 s`; shown in the report. */
  readonly label: string;
}

export type VisitBoundOf = (node: FlowNode) => VisitBound;

/** One start's own bounds: its execution without the children it launches. */
export interface OwnBounds {
  readonly start: string;
  /** Milliseconds. */
  readonly time: number;
  readonly tokens: number;
  /** The longest rollback of the execution: its undo actions' timeouts along the longest path, in milliseconds. */
  readonly rollback: number;
  /** The nodes that take time, with how: `screen-action: timeout 30 s`. */
  readonly parts: readonly string[];
  /** The nodes that bill output tokens, with how. */
  readonly tokenParts: readonly string[];
}

/** The most a path can weigh: the longest bounded path, else the cap that `maxSteps` puts on it. */
function mostWeighing(
  graph: FlowGraph,
  start: ComponentName,
  stepsCap: number,
  weight: (node: FlowNode | undefined) => number,
): number {
  const heaviest = Math.max(0, ...[...graph.nodes.values()].map(weight));
  const capped = stepsCap * heaviest;
  const path = mostStepsFrom(graph, start, weight) ?? boundedStepsFrom(graph, start, weight)?.most;
  return path === undefined ? capped : Math.min(path, capped);
}

/** The nodes that weigh something in one measure, by name, each with how it is made. */
const partsOf = (
  bounds: ReadonlyMap<string, VisitBound>,
  measure: "time" | "tokens",
): readonly string[] =>
  [...bounds]
    .filter(([, bound]) => bound[measure] > 0)
    .sort(([first], [second]) => byName(first, second))
    .map(([name, bound]) => `${name}: ${bound.label}`);

/** The bounds of one start: `maxSteps` is the limit the execution runs under. */
export function ownBoundsOf(
  graph: FlowGraph,
  start: ComponentName,
  maxSteps: number,
  boundOf: VisitBoundOf,
): OwnBounds {
  const bounds = new Map([...graph.nodes].map(([name, node]) => [name, boundOf(node)] as const));
  const weighing =
    (measure: "time" | "tokens" | "rollback") =>
    (node: FlowNode | undefined): number =>
      node === undefined ? 0 : boundOf(node)[measure];
  // what the report names: the nodes this start can reach, not every node of the workflow
  const reachable = reachableFrom([start], graph.edges);
  const reached = new Map([...bounds].filter(([name]) => reachable.has(name)));
  // the path's own weight is under `steps × heaviest` already: `maxSteps` caps only what the graph leaves unbounded
  const stepsCap = maxSteps;
  return {
    start,
    time: mostWeighing(graph, start, stepsCap, weighing("time")),
    tokens: mostWeighing(graph, start, stepsCap, weighing("tokens")),
    rollback: mostWeighing(graph, start, stepsCap, weighing("rollback")),
    parts: partsOf(reached, "time"),
    tokenParts: partsOf(reached, "tokens"),
  };
}
