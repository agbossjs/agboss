import { ForkError } from "../core/error-families/fork-errors.js";
import { errorHandlerOf, type NodeExits } from "../flow/runtime/graph-model.js";
import { ExecutionHistoryStatus } from "../infrastructure/execution-history-types.js";
import { knownStepsOf } from "./fork-counters.js";
import type { ForkGraph, ForkSource, ForkStepTarget, ForkVisit } from "./fork-types.js";

/**
 * The visits a fork can start from (#1621 §1): every ended step of the source on the main path, in the order they
 * ended, and the frontier — the visit an ended-early source stopped before. A visit in a parallel launch's branch
 * is never one (its launching step is).
 */

/** `<nodeId>:<visit>`, the way a target is listed and named. */
export const targetText = (visit: Pick<ForkVisit, "nodeId" | "visitNumber">): string =>
  `${visit.nodeId}:${String(visit.visitNumber)}`;

const isJoin = (graph: ForkGraph, nodeId: string): boolean =>
  graph.launches.some((launch) => launch.joinNodeId === nodeId);

/** Whether `nodeId` is a main-path node of the workflow. */
export const isMainPath = (graph: ForkGraph, nodeId: string): boolean =>
  nodeId !== "" &&
  graph.nodes.has(nodeId) &&
  !graph.branchNodes.has(nodeId) &&
  !isJoin(graph, nodeId);

/** `"a"` or `"a:2"`: a trailing `:<whole number from 1>` is the visit, anything else is part of the node id. */
export function stepTargetOf(fromStep: string | ForkStepTarget): ForkStepTarget {
  if (typeof fromStep !== "string") return fromStep;
  const cut = fromStep.lastIndexOf(":");
  // Stryker disable next-line StringLiteral: equivalent: neither "" nor "Stryker was here!" matches /^[1-9]\d*$/
  const visit = cut < 0 ? "" : fromStep.slice(cut + 1);
  return /^[1-9]\d*$/.test(visit)
    ? { nodeId: fromStep.slice(0, cut), visit: Number(visit) }
    : { nodeId: fromStep };
}

/** The node a step's decision leads to: a route names it, a variant its branch, anything else the plain next; a launch has none. */
function decidedNodeOf(exits: NodeExits, decision: string): string | undefined {
  if (decision.startsWith("launch:")) return undefined;
  if (decision.startsWith("route:")) return decision.slice("route:".length);
  const branch = decision.startsWith("variant:")
    ? exits.cases.get(decision.slice("variant:".length))
    : undefined;
  return (branch ?? exits.next)?.to;
}

/** The node the source would have entered after its last ended step: where an ended-early run stopped. */
function frontierNodeOf(source: ForkSource, graph: ForkGraph): string | undefined {
  const last = source.steps.at(-1);
  if (last === undefined) return source.start.name;
  const exits = graph.nodes.get(last.step.nodeId)?.exits;
  if (exits === undefined) return undefined;
  if (last.error !== undefined) return errorHandlerOf(exits, last.error)?.to;
  // Stryker disable next-line StringLiteral: equivalent: decidedNodeOf only checks launch:, route:, and variant: prefixes
  return decidedNodeOf(exits, last.decision ?? "");
}

const ENDED_EARLY = new Set<ExecutionHistoryStatus>([
  ExecutionHistoryStatus.Failed,
  ExecutionHistoryStatus.Paused,
  ExecutionHistoryStatus.Stopped,
  ExecutionHistoryStatus.Cancelled,
]);

/**
 * Every visit a fork can start from: the ended main-path steps, then the frontier of a source that ended early. None after a
 * launch that failed with an error the record does not have: the state there cannot be rebuilt.
 */
export function addressableVisits(source: ForkSource, graph: ForkGraph): readonly ForkVisit[] {
  const counts = new Map<string, number>();
  // Stryker disable next-line ArrayDeclaration: equivalent: the final filter rejects entries whose index is not <= known
  const visits: ForkVisit[] = [];
  for (const [index, { step }] of source.steps.entries()) {
    counts.set(step.nodeId, step.visitNumber);
    if (isMainPath(graph, step.nodeId))
      visits.push({ nodeId: step.nodeId, visitNumber: step.visitNumber, index });
  }
  const frontier = ENDED_EARLY.has(source.status) ? frontierNodeOf(source, graph) : undefined;
  if (frontier !== undefined && isMainPath(graph, frontier))
    visits.push({
      nodeId: frontier,
      visitNumber: (counts.get(frontier) ?? 0) + 1,
      index: source.steps.length,
    });
  const known = knownStepsOf(source, graph);
  return visits.filter((one) => one.index <= known);
}

/** The visit `fromStep` names, or the typed refusal: unknown, ambiguous or inside a parallel launch. */
export function resolveVisit(
  fromStep: string | ForkStepTarget,
  source: ForkSource,
  graph: ForkGraph,
): ForkVisit {
  const { nodeId, visit } = stepTargetOf(fromStep);
  if (graph.branchNodes.has(nodeId) || isJoin(graph, nodeId)) {
    const launchedBy = graph.launches.find(
      ({ joinNodeId, launch }) =>
        joinNodeId === nodeId || launch.branches.some((branch) => branch.node === nodeId),
    )?.launch.launcher;
    throw new ForkError.ParallelBranchStep({ nodeId, launchedBy });
  }
  const all = addressableVisits(source, graph);
  const matches = all.filter((one) => one.nodeId === nodeId);
  const found = visit === undefined ? matches : matches.filter((one) => one.visitNumber === visit);
  if (visit === undefined && matches.length > 1)
    throw new ForkError.AmbiguousVisit({ nodeId, visits: matches.map(targetText) });
  const [only] = found;
  if (only === undefined) throw new ForkError.UnknownStep({ nodeId, targets: all.map(targetText) });
  return only;
}
