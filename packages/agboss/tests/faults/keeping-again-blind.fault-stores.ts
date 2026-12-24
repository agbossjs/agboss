import { SqliteExecutionLeaseRepository, SqliteExecutionTreeRepository } from "../../src/index.js";
import type { FaultStoreSet } from "../../src/testing/faults/index.js";
import {
  CancelBlindSqliteExecutionTreeRepository,
  KeepingAgainSqliteExecutionLeaseRepository,
} from "./broken-a2a-stores.js";
import { faultStores as sqlite } from "./sqlite.fault-stores.js";

/**
 * #811 AC4 negative fixture: the SQLite set where neither fence of a start-lost task holds — the lease
 * store says "kept" to an id kept before, and the tree store never reads the cancel request back. Since
 * #1609 the read repair that keeps the id cancels its tree as well, so only a set that breaks both
 * shows the thawed start running.
 */
export const faultStores: FaultStoreSet = {
  ...sqlite,
  providers: sqlite.providers.map((store) => {
    if (store === SqliteExecutionLeaseRepository) return KeepingAgainSqliteExecutionLeaseRepository;
    if (store === SqliteExecutionTreeRepository) return CancelBlindSqliteExecutionTreeRepository;
    return store;
  }),
};
