import { PauseError } from "../core/error-families/pause-errors.js";
import { askingTrees } from "../flow/runtime/outside-step.js";
import type { ExecutionRecordRepository } from "../infrastructure/execution-record.repository.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";

/**
 * Refuses a lift of the pause of `tree` asked for by one of its own steps, by a step of a child of it, by an observer's
 * hook that its pass waits for, or by a step of another execution that one of these called for (#1857, #1894): the lift
 * would wait for the lease its own caller holds. The caller is known by its async context, so a call that reaches the application another way (HTTP, a queue, another process) is an
 * operator's, and so is work a step left behind when it ended.
 */
export function assertNotOwnExecution(tree: ExecutionTree, threadId: string): void {
  const isOwn = askingTrees().some(
    (own) => own.rootExecutionId === tree.rootExecutionId && own.tenantId === tree.tenantId,
  );
  if (isOwn) throw ownExecution(threadId);
}

/**
 * The same for a call that names the thread, before anything of the thread is changed: its roots that did not begin are its own too
 * (#1890), though none of the callers' trees is one of them.
 */
export async function assertNotOwnThread(
  records: Pick<ExecutionRecordRepository, "findByTenantIdAndRunId">,
  { tenantId, threadId }: { readonly tenantId: string; readonly threadId: string },
): Promise<void> {
  for (const own of askingTrees()) {
    if (own.tenantId !== tenantId) continue;
    const record = await records.findByTenantIdAndRunId(tenantId, own.rootExecutionId);
    if (record?.threadId === threadId) throw ownExecution(threadId);
  }
}

const ownExecution = (threadId: string): PauseError.OwnExecution =>
  new PauseError.OwnExecution({
    message: `a step or an observer's hook of thread "${threadId}" cannot lift the pause of its own execution: call app.unpause from outside it. A step may end its execution: app.stop and app.cancel work from there`,
  });
