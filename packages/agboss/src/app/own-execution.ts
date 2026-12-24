import { PauseError } from "../core/error-families/pause-errors.js";
import { rootFactsOf } from "../flow/context/frame.js";
import { askingFrames } from "../flow/runtime/outside-step.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";

/**
 * Refuses a lift of the pause of `tree` asked for by one of its own steps, by a step of a child of it, or by a step of
 * another execution that one of its steps waits for (#1857, #1894): the lift would wait for the step that asks. The caller
 * is known by its frame, so a call that reaches the application another way (HTTP, a queue, another process) is an
 * operator's, and so is work a step left behind when it ended.
 */
export function assertNotOwnExecution(tree: ExecutionTree, threadId: string): void {
  const isOwn = askingFrames().some(({ execution }) => {
    const root = rootFactsOf(execution);
    return root.executionId === tree.rootExecutionId && root.tenant.tenantId === tree.tenantId;
  });
  if (!isOwn) return;
  throw new PauseError.OwnExecution({
    message: `a step of thread "${threadId}" cannot lift the pause of its own execution: call app.unpause from outside it. A step may end its execution: app.stop and app.cancel work from there`,
  });
}
