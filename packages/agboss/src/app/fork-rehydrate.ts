import { ForkError } from "../core/error-families/fork-errors.js";
import { RequiredInputMissingError } from "../flow/runtime/hold-errors.js";
import { assertInputPresent } from "../flow/runtime/scope.js";
import type { RuntimeNode } from "../flow/runtime/graph-model.js";
import { definedOf } from "../infrastructure/clock.js";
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
  assertForkable(source);
  const target = resolveVisit(fromStep, source, graph);
  const state = stateBefore(source, graph, target);
  // Stryker disable next-line StringLiteral: equivalent: resolveVisit guarantees isMainPath(graph, target.nodeId), so the invariant message is unreachable
  const node = definedOf(graph.nodes.get(target.nodeId), "resolved visit is in graph.nodes");
  checkInput(graph, node, state);
  return state;
}

/** Refuses a record that has no state to give: compacted, unreadable, or of an execution still running. */
export function assertForkable(source: ForkSource): void {
  const { executionId } = source;
  if (source.payloadCompacted === true) throw new ForkError.PayloadCompacted({ executionId });
  if (source.checkpointUnreadable === true)
    throw new ForkError.CheckpointUnreadable({ executionId });
  if (source.status === ExecutionHistoryStatus.Running)
    throw new ForkError.RunningHeader({ executionId });
}

/** Refuses a state that lacks what the step reads, as a refusal of the fork: at run time the same lack would hold the tree. */
function checkInput(graph: ForkGraph, node: RuntimeNode, state: ForkRehydrated): void {
  try {
    assertInputPresent(graph, node, state);
  } catch (error) {
    if (!(error instanceof RequiredInputMissingError)) throw error;
    const { field, producers } = error;
    throw new ForkError.MissingInput({ nodeId: node.id, field, producers });
  }
}
