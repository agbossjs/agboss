import { pauseIdsIn } from "../../flow/runtime/remote/remote-wait.js";
import type { RemoteChildRun } from "../../flow/runtime/remote/remote-child-run.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import type { AnswerFit } from "../answer-fit.js";

/**
 * Whether an answer handed down with a claimed child, for it or for a child below it, is one this build cannot use (#1614): nothing
 * runs then, the child rests as it was, and its parent sees the answer untaken.
 */
export async function isHandedDownLeft(
  answerFit: AnswerFit | undefined,
  { tenantId, rootExecutionId: runId }: QueuedChildExecution,
  { resume }: Pick<RemoteChildRun, "resume">,
): Promise<boolean> {
  return (await answerFit?.isLeftOf({ tenantId, runId }, pauseIdsIn(resume ?? {}))) === true;
}
