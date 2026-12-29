import { onAnswerRecorded } from "../../app/answer-recorded.js";
import { DurableExecutionStatus } from "../../app/execution-control.js";
import type { ResumeRequest } from "../../app/types.js";
import type { A2ATaskRecord } from "../../infrastructure/a2a-task.repository.js";
import { isIngressApp } from "../a2a-caller.js";
import { logFailedAfterAnswer, settledOutcome, type KeptReply } from "./a2a-follow-up-outcome.js";
import { taskKeyOf, type A2ARequestCaller, type A2AServerParts } from "./a2a-server-parts.js";

/** The pauses of the task a caller may answer now, from its records. */
export async function answerablePausesOf(
  parts: A2AServerParts,
  task: A2ATaskRecord,
): Promise<readonly string[]> {
  const tree = { tenantId: task.tenantId, rootExecutionId: task.taskId, threadId: task.contextId };
  const state = await parts.control.executionStateOf(tree);
  if (state.status !== DurableExecutionStatus.Paused) return [];
  return state.pending.flatMap(({ pauseId }) => (pauseId === undefined ? [] : [pauseId]));
}

/**
 * Runs the resume here, detached from the request, and its outcome as soon as it is known: accepted once its answer is recorded
 * on the pause (#1609) — whatever the run does after is its task's status —, refused when it threw before (a cancel or another
 * answer won the pause's atomic transition: `NotPausedError`). Only the resume itself knows whether its answer was the one taken.
 */
export async function resumed(
  parts: A2AServerParts,
  caller: A2ARequestCaller,
  task: A2ATaskRecord,
  request: ResumeRequest,
): Promise<KeptReply> {
  const key = taskKeyOf(task);
  let failure: { readonly error: unknown } | undefined;
  const recorded = new Promise<true>((resolve) => {
    onAnswerRecorded(request, () => {
      resolve(true);
    });
  });
  const settled = parts.runs.start(key, async (onStream) => {
    try {
      const asCaller = { tenantId: caller.tenantId, ownerId: caller.ownerId };
      // an ingress instance (#1614) records the answer and leaves the continuing to a worker: no lease, no step here
      if (isIngressApp(parts.app)) return await parts.app.enqueueResume(request, asCaller);
      // the previous turn's last span is linked to (#1611)
      return await parts.app.resume(request, { ...asCaller, onStream, isNextTurn: true });
    } catch (error) {
      failure = { error };
      throw error;
    }
  });
  if (await Promise.race([recorded, settled])) {
    void settled.then(() => {
      if (failure !== undefined) logFailedAfterAnswer(parts, key, failure.error);
    });
    return { accepted: true };
  }
  const isStillPending = (await answerablePausesOf(parts, task)).includes(request.pauseId);
  return settledOutcome(parts, key, failure, isStillPending);
}
