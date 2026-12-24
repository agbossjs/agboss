import type { ErasureScope, StoreErasure } from "./execution-erasure.js";
import { ExecutionRecordStatus } from "./execution-record-status.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { inScopeOf } from "./in-memory-erase.js";
import { erasedTenantQueueState } from "./in-memory-queue-levels.js";
import type { QueuedRootExecution } from "./root-execution-queue.repository.js";

/** One queued root erased: tombstoned when it has a business key, else deleted; which of the two. */
export function erasedRoot(
  database: InMemoryDatabase,
  key: string,
  row: QueuedRootExecution,
): "erased" | "tombstoned" {
  if (row.idempotencyKeyDigest === undefined) {
    database.rootQueue.delete(key);
    return "erased";
  }
  const isLive =
    row.status === ExecutionRecordStatus.Queued || row.status === ExecutionRecordStatus.Running;
  database.rootQueue.set(key, {
    ...row,
    payload: null,
    erased: true,
    ...(isLive
      ? { status: ExecutionRecordStatus.Cancelled, endedAt: row.endedAt ?? row.queuedAt }
      : {}),
  });
  return "tombstoned";
}

/**
 * The queued roots (#1614): a row with a business key is tombstoned — its payload goes, `erased` is raised, the key stays so a
 * replay is refused — and any other row is deleted.
 */
export function erasedRootQueue(database: InMemoryDatabase, scope: ErasureScope): StoreErasure {
  const isIn = inScopeOf(database, scope);
  let erased = 0;
  let tombstoned = 0;
  for (const [key, row] of [...database.rootQueue]) {
    if (!isIn({ ...row, rootExecutionId: row.executionId })) continue;
    if (erasedRoot(database, key, row) === "erased") erased += 1;
    else tombstoned += 1;
  }
  const state = erasedTenantQueueState(database, scope);
  return {
    erased: { root_execution_queue: erased, ...state.erased },
    tombstoned: { root_execution_queue: tombstoned },
    cleared: {},
    notSelected: state.notSelected,
  };
}
