import type { PauseAnswerRecord } from "../flow/runtime/execution-record.js";
import { PauseStatus, type PauseRecord } from "../infrastructure/pause-record.js";
import type { RunPause } from "../reflection/run-facts.js";
import { closedPausesOf } from "../reflection/run-pauses.js";
import type { AppDeps } from "./app-deps.js";
import type { TreeState } from "./tree-move-types.js";
import type { PauseInterval } from "./tree-summary.js";

/** The pauses of an ended tree as the reflection rollups count them (#1664), and when each waited, read from its stores. */

/** The pauses of a tree and the times each was open. */
export interface TreePauses {
  readonly pauses: readonly RunPause[];
  readonly intervals: readonly PauseInterval[];
  /** The pauses as its store keeps them. */
  readonly stored: readonly PauseRecord[];
}

/** The root's node a stored pause waits below: the first part of the branch key its root's step launched. */
function launchNodeOf(pause: PauseRecord): string | undefined {
  const prefix = `${pause.rootExecutionId}:`;
  const key = pause.branchKeys?.find((one) => one.startsWith(prefix));
  return key?.slice(prefix.length).split(":")[0];
}

/** A pause that still waits when its tree has ended: the end closes it after this. */
const leftWaitingOf = (nodeId: string): RunPause => ({
  nodeId,
  isOpened: true,
  isAbandoned: true,
  isCorrected: false,
});

/** Whether the log's `answer` is of the stored `pause`: by its id, and by its step for the pause whose id only its channel has. */
const isOfPause = (answer: PauseAnswerRecord, pause: PauseRecord): boolean =>
  answer.pauseId === undefined
    ? answer.executionId === pause.executionId &&
      answer.step.nodeId === pause.nodeId &&
      answer.askedAt.getTime() === pause.askedAt.getTime()
    : answer.pauseId === pause.pauseId;

/**
 * The pauses of the ended tree: the closed ones from the answers log, the ones it left waiting from the pause store. The tree's end
 * closes those while this reads (`launchedBy`: the root's node of each child that ended): the store is read first, so a pause closed in between is in both, and counts from the log.
 */
export async function treePausesOf(
  { answers, pauses }: Pick<NonNullable<AppDeps["pause"]>, "answers" | "pauses">,
  { tenantId, runId }: Pick<TreeState, "tenantId" | "runId">,
  launchedBy: ReadonlyMap<string, string>,
): Promise<TreePauses> {
  const stored = await pauses.findAllByTenantIdAndRootExecutionId(tenantId, runId);
  const closed = await answers.findPauseAnswersByTenantIdAndRootExecutionId(tenantId, runId);
  const launched = new Map(launchedBy);
  for (const pause of stored) {
    const node = launchNodeOf(pause);
    if (pause.executionId !== runId && node !== undefined) launched.set(pause.executionId, node);
  }
  const waiting = stored.filter(
    (pause) =>
      pause.status === PauseStatus.Pending && !closed.some((answer) => isOfPause(answer, pause)),
  );
  return {
    stored,
    pauses: [
      ...closedPausesOf(closed, launched),
      ...waiting.map((one) => leftWaitingOf(launched.get(one.executionId) ?? one.nodeId)),
    ],
    intervals: [
      ...closed.map(({ askedAt, resolvedAt }) => ({ askedAt, resolvedAt })),
      ...waiting.map(({ askedAt }) => ({ askedAt, resolvedAt: undefined })),
    ],
  };
}
