import type { PinnedRun } from "../turns/index.js";
import { isTerminalA2ATaskState, type A2ATaskRepository } from "./a2a-task.repository.js";

/**
 * The Turn of a run an A2A task is not settled for (#1661): a task's id is its run's root execution id, and while the task is
 * not terminal its state is read from that Turn (`GetTask` repairs a status an at-most-once event missed from it), so the
 * sliding window of an active thread must not remove it. A terminal task holds its outcome itself, and a Turn of a run with
 * no task is nobody's but its thread's. A task never leaves a terminal state, so a Turn that is not pinned cannot become so.
 */
export const unsettledTaskPin =
  (tasks: Pick<A2ATaskRepository, "findById">): PinnedRun =>
  async ({ tenantId, rootExecutionId }) => {
    const task = await tasks.findById({ tenantId, taskId: rootExecutionId });
    return task !== undefined && !isTerminalA2ATaskState(task.status.state);
  };
