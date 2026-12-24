import { ExecutionOperation } from "../core/observability.js";
import { withinChange } from "../core/made-change.js";
import { checkedCallers } from "../flow/context/context-values.js";
import { namedTenantId } from "../flow/context/tenant-context.js";
import type { RootExecutionQueueRepository } from "../infrastructure/root-execution-queue.repository.js";
import type { PauseRecord } from "../infrastructure/paused-execution.repository.js";
import { assertNotExternallyPaused } from "./external-pause.js";
import { pauseOf } from "./pause-respondent.js";
import {
  answerGivenBy,
  recordAnswer,
  treeOfPause,
  type RecordedAnswer,
  type ResumeParts,
} from "./resume.js";
import type { AnyTenantApp, ResumeOptions, ResumeRequest } from "./types.js";
import type { WorkflowApp } from "./workflow-app.js";

/** What the first phase of a resume found and recorded. */
export interface FirstPhase {
  readonly tenantId: string;
  readonly pause: PauseRecord;
  readonly answer: RecordedAnswer;
}

/**
 * The first phase of `app.resume` and of `app.enqueueResume` (#1614): the pause found, the call's callers checked, a tree
 * frozen by `app.pause` refused, the answer recorded (`Pending → Resolved`, atomic, a refusal observed — naming the thread once
 * the pause is known). It takes no lease and moves nothing; `operation` names the call in a refusal's event.
 */
export async function firstPhaseOf(
  parts: ResumeParts,
  request: ResumeRequest,
  call: ResumeOptions,
  operation: ExecutionOperation,
): Promise<FirstPhase> {
  const tenantId = namedTenantId(call.tenantId);
  const requested = { operation, tenantId };
  const pause = await parts.admit(requested, () => {
    parts.accepting();
    checkedCallers("ResumeOptions", { ...call, tenantId });
    answerGivenBy(request);
    return pauseOf(parts.pauses, request, tenantId);
  });
  const answer = await parts.admit({ ...requested, threadId: pause.threadId }, async () => {
    await assertNotExternallyPaused(parts.leases, treeOfPause(pause));
    return recordAnswer(parts, pause, request, call);
  });
  return { tenantId, pause, answer };
}

/**
 * `app.resume` in two phases (Q58): the answer recorded on its pause (`firstPhaseOf`), then the tree moved under its
 * lease, as the thread's owner (`executionContext.ownerId`).
 */
export const resumeOf =
  (parts: ResumeParts): AnyTenantApp["resume"] =>
  async (request, call = {}) => {
    const { tenantId, pause, answer } = await firstPhaseOf(
      parts,
      request,
      call,
      ExecutionOperation.Resume,
    );
    return withinChange(async () => {
      const ownerId = await parts.ownerOf(tenantId, pause.threadId);
      return parts.moves.resumed(answer, { ...call, ownerId });
    });
  };

/** Wakes the workers: only a hint, so one that fails is told and never undoes a recorded answer — their sweep takes the tree. */
async function wokenOf(
  parts: Pick<ResumeParts, "log">,
  rootQueue: RootExecutionQueueRepository,
  pause: PauseRecord,
): Promise<void> {
  try {
    await rootQueue.notifyWorkAvailable?.();
  } catch (error) {
    parts.log.warn(
      "resume.wake-failed",
      `the answer of execution ${pause.rootExecutionId} is recorded, but waking the workers failed (${error instanceof Error ? error.name : typeof error}): their next sweep continues it`,
      { executionId: pause.rootExecutionId, tenantId: pause.tenantId },
    );
  }
}

/**
 * `app.enqueueResume` (#1614, ADR-0045): the first phase of `app.resume` and nothing more — who answers is checked, the decision
 * validated or the reply read, `Pending → Resolved` written atomically and the root's record marked `running` again — with no
 * lease taken and no step run in this process. The workers are woken; the orphan-wake sweep of one of them takes the tree
 * under its lease and continues it, so a crash of this call after the answer was recorded loses nothing.
 */
export const enqueueResumeOf =
  (parts: ResumeParts, rootQueue: RootExecutionQueueRepository): WorkflowApp["enqueueResume"] =>
  async (request, call = {}) => {
    const { tenantId, pause } = await firstPhaseOf(
      parts,
      request,
      call,
      ExecutionOperation.EnqueueResume,
    );
    await wokenOf(parts, rootQueue, pause);
    return {
      pauseId: pause.pauseId,
      rootExecutionId: pause.rootExecutionId,
      threadId: pause.threadId,
      tenantId,
      status: "recorded",
    };
  };
