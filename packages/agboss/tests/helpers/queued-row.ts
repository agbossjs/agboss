import type { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../../src/infrastructure/root-execution-queue.repository.js";

const TENANT = "default";

const rowsOf = (queue: RootExecutionQueueRepository): InMemoryDatabase["rootQueue"] =>
  (Reflect.get(queue, "database") as InMemoryDatabase).rootQueue;

/**
 * The row of a queued root as another instance wrote it: `change` over what the queue in memory holds. A root that was withdrawn is
 * over (#1689), so its id cannot be withdrawn and queued again.
 */
export function rewrittenRow(
  queue: RootExecutionQueueRepository,
  executionId: string,
  change: Partial<QueuedRootExecution>,
): void {
  const key = treeKeyOf(TENANT, executionId);
  const row = rowsOf(queue).get(key);
  if (row === undefined) throw new Error(`${executionId} has no row`);
  rowsOf(queue).set(key, { ...row, ...change });
}
