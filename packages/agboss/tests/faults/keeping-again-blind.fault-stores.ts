import { SqliteExecutionLeaseRepository, SqliteExecutionTreeRepository } from "../../src/index.js";
import type { FaultStoreSet } from "../../src/testing/faults/index.js";
import {
  CancelBlindSqliteExecutionTreeRepository,
  KeepingAgainCancelBlindSqliteExecutionLeaseRepository,
} from "./broken-a2a-stores.js";
import { faultStores as sqlite } from "./sqlite.fault-stores.js";

/**
 * #811 AC4 negative fixture: the SQLite set where neither fence of a start-lost task holds — the lease
 * store says "kept" to an id kept before and hides its cancel mark from reads, and the tree store never
 * reads the cancel request back. Since #1609 and 0a4802c38, both cancel-read guards stop the thawed
 * start, so only a set that blinds both shows it running.
 */
export const faultStores: FaultStoreSet = {
  ...sqlite,
  providers: sqlite.providers.map((store) => {
    if (store === SqliteExecutionLeaseRepository)
      return KeepingAgainCancelBlindSqliteExecutionLeaseRepository;
    if (store === SqliteExecutionTreeRepository) return CancelBlindSqliteExecutionTreeRepository;
    return store;
  }),
};
