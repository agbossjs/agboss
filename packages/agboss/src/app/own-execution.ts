import { PauseError } from "../core/error-families/pause-errors.js";
import { askingTrees } from "../flow/runtime/outside-step.js";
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
  if (!isOwn) return;
  throw new PauseError.OwnExecution({
    message: `a step or an observer's hook of thread "${threadId}" cannot lift the pause of its own execution: call app.unpause from outside it. A step may end its execution: app.stop and app.cancel work from there`,
  });
}
