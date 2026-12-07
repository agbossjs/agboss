import type { ExecutionControl } from "../../app/execution-control.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { ErasureInProgressError } from "../../core/erasure-errors.js";
import type { A2ATaskRecord } from "../../infrastructure/a2a-task.repository.js";

/**
 * The claim that fences an A2A task's id before its execution began (#807, #1471): it carries the task's
 * owner and thread (its context), so an unstarted tree is found by an owner's or a thread's erasure like any
 * other. A task of an erased tree, or of a selector an erasure blocks, can never start: the claim is refused
 * and the task is as good as fenced (`true`, the id is not kept now and no start can keep it).
 */
export async function claimedUnstarted(
  control: Pick<ExecutionControl, "claimExecutionId">,
  task: Pick<A2ATaskRecord, "taskId" | "tenantId" | "ownerId" | "contextId">,
): Promise<boolean> {
  try {
    return await control.claimExecutionId({
      executionId: task.taskId,
      tenantId: task.tenantId,
      ownerId: task.ownerId,
      threadId: task.contextId,
    });
  } catch (error) {
    if (error instanceof ErasureInProgressError || error instanceof ExecutionError.Erased)
      return true;
    throw error;
  }
}
