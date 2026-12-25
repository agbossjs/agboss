import { approvalCorrectionOf } from "../flow/runtime/approval-correction.js";
import type { EndedChildRecord } from "../flow/runtime/child-records.js";
import type { PauseAnswerRecord } from "../flow/runtime/execution-record.js";
import { PauseResolution } from "../infrastructure/pause-record.js";
import type { RunPause } from "./run-facts.js";

/** The closed pauses of an ended tree as the rollups count them (#1664). */

/** The ways a pause closes with nobody's answer: its deadline passed (its channel deciding then or not), or its tree ended first. */
const UNANSWERED: ReadonlySet<PauseResolution> = new Set([
  PauseResolution.Expired,
  PauseResolution.DecidedOnExpiry,
  PauseResolution.Cancelled,
  PauseResolution.TreeEnded,
]);

/** The ways a log entry is no wait of its own: decided at once, or moved to another pause that has its own entry. */
const NOT_OPENED: ReadonlySet<PauseResolution> = new Set([
  PauseResolution.Decided,
  PauseResolution.Reassigned,
]);

/** The root's node each execution below it ran in, from the children that ended. */
export function launchNodesOf(children: readonly EndedChildRecord[]): Map<string, string> {
  const nodes = new Map<string, string>();
  const visit = (child: EndedChildRecord, nodeId: string): void => {
    nodes.set(child.executionId, nodeId);
    for (const below of child.children) visit(below, nodeId);
  };
  for (const child of children) visit(child, child.launchedBy.nodeId);
  return nodes;
}

/** A pause the log keeps, closed. */
const closedPauseOf = (answer: PauseAnswerRecord, nodeId: string): RunPause => ({
  nodeId,
  isOpened: !NOT_OPENED.has(answer.resolution),
  // an answer its run never took was still given
  isAbandoned: UNANSWERED.has(answer.resolution) && answer.isTaken !== false,
  isCorrected: approvalCorrectionOf(answer) !== undefined,
});

/** The closed pauses of a tree, each at the root's node it counts under. */
export const closedPausesOf = (
  closed: readonly PauseAnswerRecord[],
  launched: ReadonlyMap<string, string>,
): readonly RunPause[] =>
  closed.map((one) => closedPauseOf(one, launched.get(one.executionId) ?? one.step.nodeId));
