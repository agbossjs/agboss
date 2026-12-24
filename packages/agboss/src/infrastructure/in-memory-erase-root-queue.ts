import { ErasureKind, type ErasureScope, type StoreErasure } from "./execution-erasure.js";
import { ExecutionRecordStatus } from "./execution-record-status.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { inScopeOf, type RowKeys } from "./in-memory-erase.js";
import { erasedTenantQueueState } from "./in-memory-queue-levels.js";
import type { QueuedRootExecution } from "./root-execution-queue.repository.js";

/**
 * What names a queued root to a scope. A row that names its owner is an owner's by that and by its tree, never through its thread
 * (#1609), as the SQLite store selects: a root is queued before its thread is there, so two owners' may wait on one thread id.
 */
const keysOf = (row: QueuedRootExecution, scope: ErasureScope): RowKeys => ({
  ...row,
  rootExecutionId: row.executionId,
  ...(scope.kind === ErasureKind.Owner && row.ownerId !== undefined ? { threadId: undefined } : {}),
});

/**
 * The queued roots (#1614): a row with a business key is tombstoned — its payload goes, `erased` is raised, the key stays so a
 * replay is refused — and any other row is deleted.
 */
export function erasedRootQueue(database: InMemoryDatabase, scope: ErasureScope): StoreErasure {
  const isIn = inScopeOf(database, scope);
  let erased = 0;
  let tombstoned = 0;
  for (const [key, row] of [...database.rootQueue]) {
    if (!isIn(keysOf(row, scope))) continue;
    if (row.idempotencyKeyDigest === undefined) {
      database.rootQueue.delete(key);
      erased += 1;
    } else {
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
      tombstoned += 1;
    }
  }
  const state = erasedTenantQueueState(database, scope);
  return {
    erased: { root_execution_queue: erased, ...state.erased },
    tombstoned: { root_execution_queue: tombstoned },
    cleared: {},
    notSelected: state.notSelected,
  };
}
