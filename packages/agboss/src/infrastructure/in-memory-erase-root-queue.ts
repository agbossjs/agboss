import type { ErasureScope, StoreErasure } from "./execution-erasure.js";
import { ExecutionRecordStatus } from "./execution-record-status.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { deletedWhere, inScopeOf, none } from "./in-memory-erase.js";

/**
 * The queued roots (#1614): a row with a business key is tombstoned — its payload goes, `erased` is raised, the key stays so a
 * replay is refused — and any other row is deleted.
 */
export function erasedRootQueue(database: InMemoryDatabase, scope: ErasureScope): StoreErasure {
  const isIn = inScopeOf(database, scope);
  let tombstoned = 0;
  const erased = deletedWhere(database.rootQueue, (key, row) => {
    const keys = { ...row, rootExecutionId: row.executionId };
    if (!isIn(keys)) return false;
    if (row.idempotencyKeyDigest === undefined) return true;
    if (row.erased !== true) {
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
    return false;
  });
  return {
    ...none(),
    erased: { root_execution_queue: erased },
    tombstoned: { root_execution_queue: tombstoned },
  };
}
