import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomIdGenerator } from "../../../src/infrastructure/clock.js";
import {
  InMemoryExecutionLeaseRepository,
  type StoreDescriptor,
} from "../../../src/infrastructure/execution-lease.repository.js";
import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { SqliteConnection } from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionRecordRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { SqlitePausedExecutionRepository } from "../../../src/infrastructure/sqlite/sqlite-paused-execution.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { openedSettings } from "../../../src/storage/settings.js";
import type {
  SplitQueueStores,
  SplitQueuesContractTarget,
} from "../../../src/testing/contracts/split-queues.contract.js";

/** In-memory child queue declaring a different backend (`"other"`). */
export class OtherBackendChildQueue extends InMemoryChildExecutionQueueRepository {
  static override readonly store: StoreDescriptor = { backend: "other" };
}

/** Wraps a store, replacing selected methods while keeping its prototype and `static store`. */
export function patchStore<T extends object>(
  store: T,
  overrides: Partial<Record<keyof T, unknown>>,
): T {
  return new Proxy(store, {
    get(target, prop, receiver): unknown {
      if (prop in overrides) return overrides[prop as keyof T];
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

/** Builds a working split-queues contract target, letting a fixture break one behavior. */
export function brokenSplitTarget(
  name: string,
  sabotage: (stores: SplitQueueStores, childDb: InMemoryDatabase) => SplitQueueStores,
): SplitQueuesContractTarget {
  return {
    name,
    world: ({ clock, storeClock, application }) => {
      const dir = mkdtempSync(join(tmpdir(), "agboss-split-broken-"));
      const conn = new SqliteConnection(
        openedSettings({ kind: "sqlite", path: join(dir, "db.sqlite") }),
      );
      const childDb = new InMemoryDatabase();
      const base: SplitQueueStores = {
        leases: new SqliteExecutionLeaseRepository(conn, storeClock, application),
        records: new SqliteExecutionRecordRepository(conn, clock, application, randomIdGenerator),
        pausedExecutions: new SqlitePausedExecutionRepository(conn, clock),
        rootQueue: new SqliteRootExecutionQueueRepository(conn, storeClock, application),
        childQueue: new OtherBackendChildQueue(clock, application, childDb),
      };
      return {
        stores: sabotage(base, childDb),
        childLeases: new InMemoryExecutionLeaseRepository(storeClock, application, childDb),
        close: () => {
          conn.onDestroy();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  };
}
