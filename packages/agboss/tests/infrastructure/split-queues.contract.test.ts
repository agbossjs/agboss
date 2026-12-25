/**
 * #786, #1616: runs the published `splitQueuesContract` (all 14 cases) against SQLite DB stores
 * joined with an in-memory child queue declaring a different backend (`"other"`).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import {
  InMemoryExecutionLeaseRepository,
  type StoreDescriptor,
} from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionRecordRepository } from "../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { SqlitePausedExecutionRepository } from "../../src/infrastructure/sqlite/sqlite-paused-execution.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { openedSettings } from "../../src/storage/settings.js";
import { splitQueuesContract } from "../../src/testing/contracts/split-queues.contract.js";

/** An in-memory child queue posing as a separate backend (e.g. Redis). */
class OtherBackendChildQueue extends InMemoryChildExecutionQueueRepository {
  static override readonly store: StoreDescriptor = { backend: "other" };
}

splitQueuesContract({
  name: "SQLite DB + other-backend in-memory child queue",
  world: ({ clock, storeClock, application }) => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-split-contract-"));
    const conn = new SqliteConnection(
      openedSettings({ kind: "sqlite", path: join(dir, "db.sqlite") }),
    );
    const childDb = new InMemoryDatabase();
    return {
      stores: {
        leases: new SqliteExecutionLeaseRepository(conn, storeClock, application),
        records: new SqliteExecutionRecordRepository(conn, clock, application, randomIdGenerator),
        pausedExecutions: new SqlitePausedExecutionRepository(conn, clock),
        rootQueue: new SqliteRootExecutionQueueRepository(conn, storeClock, application),
        childQueue: new OtherBackendChildQueue(clock, application, childDb),
      },
      childLeases: new InMemoryExecutionLeaseRepository(storeClock, application, childDb),
      close: () => {
        conn.onDestroy();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  },
});
