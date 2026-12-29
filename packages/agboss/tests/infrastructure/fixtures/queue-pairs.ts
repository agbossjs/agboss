import type { ExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease-contract.js";
import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import type { ChildExecutionQueueRepository } from "../../../src/infrastructure/child-execution-queue.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import type { RootExecutionQueueRepository } from "../../../src/infrastructure/root-execution-queue.repository.js";
import { SqliteChildExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { storeClockOf } from "../../helpers/store-clock.js";
import {
  applicationOn,
  connectionTo,
  preparedSqlitePath,
  withoutDiskSync,
} from "../contracts/store-kinds.js";

/** Both queues and the leases of one backing store, for `instanceId`, on `clock`. */
export interface QueuePair {
  readonly clock: VirtualClock;
  readonly roots: RootExecutionQueueRepository;
  readonly children: ChildExecutionQueueRepository;
  readonly leases: ExecutionLeaseRepository;
  /** How many virtual times of tenants the store keeps, over all levels. */
  readonly statesKept: () => number;
  /** How many levels the store keeps a virtual time of. */
  readonly levelsKept: () => number;
}

/** One backing store: a pair of queues for each call, the same rows. */
export type OpenedStore = (clock?: VirtualClock, instanceId?: string) => QueuePair;

export function inMemoryStore(): OpenedStore {
  const database = new InMemoryDatabase();
  return (clock = new VirtualClock(), instanceId = "i-1") => {
    const application = applicationOn("in-memory", instanceId);
    return {
      clock,
      roots: new InMemoryRootExecutionQueueRepository(storeClockOf(clock), application, database),
      children: new InMemoryChildExecutionQueueRepository(clock, application, database),
      leases: new InMemoryExecutionLeaseRepository(storeClockOf(clock), application, database),
      statesKept: () =>
        [...database.queueLevels.values()].reduce((sum, { tenants }) => sum + tenants.size, 0),
      levelsKept: () => database.queueLevels.size,
    };
  };
}

export function sqliteStore(): OpenedStore {
  const path = preparedSqlitePath();
  return (clock = new VirtualClock(), instanceId = "i-1") => {
    const connection = withoutDiskSync(connectionTo(path));
    const application = applicationOn(path, instanceId);
    return {
      clock,
      roots: new SqliteRootExecutionQueueRepository(connection, storeClockOf(clock), application),
      children: new SqliteChildExecutionQueueRepository(connection, clock, application),
      leases: new SqliteExecutionLeaseRepository(connection, storeClockOf(clock), application),
      statesKept: () =>
        Number(
          connection.database.prepare("SELECT COUNT(*) AS n FROM tenant_queue_state").get()?.n,
        ),
      levelsKept: () =>
        Number(connection.database.prepare("SELECT COUNT(*) AS n FROM queue_system_time").get()?.n),
    };
  };
}

export const STORES = [
  ["in-memory", inMemoryStore],
  ["SQLite", sqliteStore],
] as const;
