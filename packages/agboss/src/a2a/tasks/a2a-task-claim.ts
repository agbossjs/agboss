import type { ExecutionCancelOutcome, ExecutionControl } from "../../app/execution-control.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { ErasureInProgressError } from "../../core/erasure-errors.js";
import type { A2ATaskRecord } from "../../infrastructure/a2a-task.repository.js";

/** What names a task's tree and who owns it. */
type TaskTree = Pick<A2ATaskRecord, "taskId" | "tenantId" | "ownerId" | "contextId">;

/** The durable cancel of a task's tree, asked before the task is answered as over; what became of the tree. */
export const cancelledTree = (
  control: Pick<ExecutionControl, "cancelExecution">,
  task: TaskTree,
): Promise<ExecutionCancelOutcome> =>
  control.cancelExecution({
    tenantId: task.tenantId,
    rootExecutionId: task.taskId,
    threadId: task.contextId,
    ownerId: task.ownerId,
  });

/**
 * The claim that fences an A2A task's id before its execution began (#807, #1471): it carries the task's
 * owner and thread (its context), so an unstarted tree is found by an owner's or a thread's erasure like any
 * other. A task of an erased tree, or of a selector an erasure blocks, can never start: the claim is refused
 * and the task is as good as fenced (`true`, the id is not kept now and no start can keep it). An ingress goes on with an id
 * that is kept already (#1609, `enqueue-id.ts`), so the fence is the claim and the tree's cancel mark: a root queued under the id
 * by an accept that thaws later is ended before its first step.
 */
export async function claimedUnstarted(
  control: Pick<ExecutionControl, "claimExecutionId" | "cancelExecution">,
  task: TaskTree,
): Promise<boolean> {
  try {
    const isClaimed = await control.claimExecutionId({
      executionId: task.taskId,
      tenantId: task.tenantId,
      ownerId: task.ownerId,
      threadId: task.contextId,
    });
    if (isClaimed) await cancelledTree(control, task);
    return isClaimed;
  } catch (error) {
    if (error instanceof ErasureInProgressError || error instanceof ExecutionError.Erased)
      return true;
    throw error;
  }
}
