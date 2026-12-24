import { DurableExecutionStatus, ExecutionCancelOutcome } from "../../app/execution-control.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import type { A2ATaskRecord } from "../../infrastructure/a2a-task.repository.js";
import { isIngressApp } from "../a2a-caller.js";
import { cancelledTree, claimedUnstarted } from "../tasks/a2a-task-claim.js";
import { failedStatusOf } from "../tasks/task-status.js";
import { endedUnstarted, type A2AServerParts } from "./a2a-server-parts.js";
import { A2AInternalError } from "./a2a-wire-errors.js";

/** What a cancel says of a tree that ran no step: none ever will. */
const UNSTARTED: ReadonlySet<ExecutionCancelOutcome> = new Set([
  ExecutionCancelOutcome.AwaitingStart,
  ExecutionCancelOutcome.Ended,
]);

/**
 * A start the app refused before its execution began (another owner's context, invalid context
 * values, an exhausted budget): no execution will ever run under the task's id — it is fenced now,
 * in case the refusal came before the id was kept — so the task ends `FAILED` with the refusal's
 * code at once, not at the start timeout. A duplicate start (another one runs it) and an execution
 * that began, or waits in the queue (its records end it), change nothing. An id the refused start itself kept may be another
 * accept's as well (#1609, a resend on another ingress): its tree is cancelled first, so a root queued meanwhile never runs
 * beside a task that is `FAILED`; the files of an ingress's root go last.
 */
export async function refusedStart(
  parts: A2AServerParts,
  task: A2ATaskRecord,
  error: unknown,
): Promise<void> {
  if (error instanceof ExecutionError.DuplicateExecutionId) return;
  const tree = { tenantId: task.tenantId, rootExecutionId: task.taskId, threadId: task.contextId };
  const isFenced = await claimedUnstarted(parts.control, task);
  const state = await parts.control.executionStateOf(tree);
  if (state.status !== DurableExecutionStatus.NotStarted) return;
  if (!isFenced && !UNSTARTED.has(await cancelledTree(parts.control, task))) return;
  const refusal = error instanceof Error ? error : new A2AInternalError();
  await endedUnstarted(parts, task, failedStatusOf(refusal));
  if (isIngressApp(parts.app))
    await parts.files.store.deleteByOwner({ tenantId: task.tenantId, ownerId: task.taskId });
}
