import { SqliteExecutionLeaseRepository, SqliteExecutionTreeRepository } from "../../src/index.js";
import type { FaultStoreSet } from "../../src/testing/faults/index.js";
import {
  CancelBlindSqliteExecutionLeaseRepository,
  CancelBlindSqliteExecutionTreeRepository,
} from "./broken-a2a-stores.js";
import { faultStores as sqlite } from "./sqlite.fault-stores.js";

/**
 * #811 AC4 negative fixture: the SQLite set where neither cancel-read guard sees a cancel request —
 * the tree store never reads the request key back and the lease store hides its cancel mark from
 * reads (while keeping `requestCancel` and the transaction write fence intact).
 */
export const faultStores: FaultStoreSet = {
  ...sqlite,
  providers: sqlite.providers.map((store) => {
    if (store === SqliteExecutionLeaseRepository) return CancelBlindSqliteExecutionLeaseRepository;
    if (store === SqliteExecutionTreeRepository) return CancelBlindSqliteExecutionTreeRepository;
    return store;
  }),
};
