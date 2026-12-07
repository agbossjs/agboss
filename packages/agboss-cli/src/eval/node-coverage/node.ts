import { NodeState, type CoverageSuite, type CoverageInput, type NodeCoverage } from "./model.js";
import { declares, type GraphNodeEntry } from "./graph.js";
import { deltaOf, healthOf, previousRatesOf, runsOf, slicesOf } from "./health.js";
import {
  assertedOf,
  countCase,
  emptyDeclared,
  figuresOf,
  isApproved,
  liveVisitsOf,
  stateOf,
  sumOf,
  visitsOf,
  type Seen,
} from "./seen.js";

/** What the approved cases of a node did with it, live and replayed. */
function executionOf(
  approved: readonly Seen[],
  name: string,
): Pick<NodeCoverage, "live" | "assertions" | "replayed"> {
  const live = approved.filter((seen) => liveVisitsOf(seen, name) > 0);
  const replayed = approved.filter((seen) => (figuresOf(seen, name)?.replayed ?? 0) > 0);
  const asserted = live.filter((seen) => assertedOf(seen, name) > 0);
  const kinds = (kind: "trajectory" | "retrieval" | "judge"): number =>
    sumOf(asserted.map((seen) => figuresOf(seen, name)?.assertions[kind] ?? 0));
  return {
    live: { cases: live.length, visits: sumOf(live.map((seen) => liveVisitsOf(seen, name))) },
    assertions: {
      cases: asserted.length,
      trajectory: kinds("trajectory"),
      retrieval: kinds("retrieval"),
      judge: kinds("judge"),
    },
    replayed: {
      cases: replayed.length,
      visits: sumOf(replayed.map((seen) => figuresOf(seen, name)?.replayed ?? 0)),
    },
  };
}

/** What the cases that visited a node cost, against the baseline, and by cohort. */
function figuresOfNode(
  visited: readonly Seen[],
  name: string,
  context: NodeContext,
): Pick<NodeCoverage, "health" | "slices" | "delta"> {
  const { previous } = context.input;
  const health = healthOf(visited, name);
  return {
    health,
    slices: slicesOf(
      visited,
      previous === undefined ? new Map() : previousRatesOf(previous, context.suites, name),
    ),
    delta: deltaOf(health, previous, context.suites, name),
  };
}

/** What node coverage is computed from. */
export interface NodeContext {
  readonly input: CoverageInput;
  readonly reach: (workflow: string) => ReadonlySet<string>;
  readonly suites: readonly CoverageSuite[];
  readonly seen: readonly Seen[];
}

/** One node of the report (#867). */
export function nodeOf(name: string, entry: GraphNodeEntry, context: NodeContext): NodeCoverage {
  const declaring = context.suites.filter((suite) => declares(suite, name, entry, context.reach));
  const names = new Set(declaring.map((suite) => suite.name));
  const cases = context.seen.filter((seen) => names.has(seen.suite.name));
  const approved = cases.filter(isApproved);
  const declared = emptyDeclared();
  for (const seen of cases) countCase(declared, seen.one);
  const visitedByApproved = approved.filter((seen) => visitsOf(seen, name) > 0);
  const state = stateOf(approved, name);
  return {
    node: name,
    kind: entry.node.kind,
    workflows: entry.workflows,
    state,
    isBlind: state !== NodeState.Verified,
    suites: declaring.map((suite) => suite.name).sort(),
    declared,
    ...executionOf(approved, name),
    runs: runsOf(visitedByApproved),
    ...figuresOfNode(
      cases.filter((seen) => visitsOf(seen, name) > 0),
      name,
      context,
    ),
  };
}
