import { ForkError } from "../core/error-families/fork-errors.js";
import { assertInputPresent } from "../flow/runtime/scope.js";
import { ExecutionHistoryStatus } from "../infrastructure/execution-history-types.js";
import { stateBefore } from "./fork-project.js";
import type { ForkGraph, ForkRehydrated, ForkSource, ForkStepTarget } from "./fork-types.js";
import { resolveVisit } from "./fork-visits.js";

/**
 * The exact `ExecutionState` right before a visit of a kept execution (#1621 §1): refused before any model call
 * when the record has none to give (compacted, unreadable, still running), the step is no visit it can start from,
 * or the scope it rebuilt does not satisfy the node's input (#1458).
 */
export function rehydrate(
  source: ForkSource,
  graph: ForkGraph,
  fromStep: string | ForkStepTarget,
): ForkRehydrated {
  const { executionId } = source;
  if (source.payloadCompacted === true) throw new ForkError.PayloadCompacted({ executionId });
  if (source.checkpointUnreadable === true)
    throw new ForkError.CheckpointUnreadable({ executionId });
  if (source.status === ExecutionHistoryStatus.Running)
    throw new ForkError.RunningHeader({ executionId });
  const target = resolveVisit(fromStep, source, graph);
  const state = stateBefore(source, graph, target);
  const node = graph.nodes.get(target.nodeId);
  if (node !== undefined) assertInputPresent(graph, node, state);
  return state;
}
