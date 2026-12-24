import { PauseError } from "../core/error-families/pause-errors.js";
import { currentFrame, rootFactsOf } from "../flow/context/frame.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";

/**
 * Refuses a lift of the pause of `tree` asked for by one of its own steps, or by a step of a child of it (#1857): the
 * lift would wait for the step that asks, or start a second pass inside it. The caller is known by its frame, so a call
 * that reaches the application another way (HTTP, a queue, another process) is an operator's.
 */
export function assertNotOwnExecution(tree: ExecutionTree, threadId: string): void {
  const frame = currentFrame();
  if (frame === undefined) return;
  const root = rootFactsOf(frame.execution);
  if (root.executionId !== tree.rootExecutionId || root.tenant.tenantId !== tree.tenantId) return;
  throw new PauseError.OwnExecution({
    message: `a step of thread "${threadId}" cannot lift the pause of its own execution: call app.unpause from outside it. A step may end its execution: app.stop and app.cancel work from there`,
  });
}
