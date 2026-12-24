import type { ErasureScope, StoreErasure } from "./execution-erasure.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { inScopeOf } from "./in-memory-erase.js";
import { erasedTenantQueueState } from "./in-memory-queue-levels.js";

/** The queued children of the scope (#333), and — for a tenant's erasure — the tenant's virtual time (#1616). */
export function erasedChildQueue(database: InMemoryDatabase, scope: ErasureScope): StoreErasure {
  const isIn = inScopeOf(database, scope);
  let erased = 0;
  for (const [key, row] of [...database.childQueue])
    if (isIn(row)) {
      database.childQueue.delete(key);
      erased += 1;
    }
  const state = erasedTenantQueueState(database, scope);
  return {
    erased: { child_execution_queue: erased, ...state.erased },
    tombstoned: {},
    cleared: {},
    notSelected: state.notSelected,
  };
}
