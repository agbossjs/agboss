import { describe, expect, it } from "vitest";
import { leasesBesideRecords } from "../../src/application/instance-own-build.js";
import { provide, type Class, type Provider } from "../../src/components/injection.js";
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import {
  EXECUTION_ID_STORE,
  type ExecutionIdStore,
} from "../../src/infrastructure/execution-id-store.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import {
  InMemoryExecutionRecordRepository,
  TurnStoreRecordRepository,
} from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionRecordRepository } from "../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { createSqliteTurnStore } from "../../src/turns/index.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { applicationOn, connectionTo } from "../infrastructure/contracts/store-kinds.js";

/**
 * #1614: whether the lease rows are on the database of the records, which decides whether a build's stamp proves its lease in the store's
 * transaction or only in the process that writes it.
 */
const clock = new VirtualClock();
const context = applicationOn(":memory:");

class RemoteLeases extends InMemoryExecutionLeaseRepository {
  static override readonly store = { backend: "redis" };
}

const inMemoryLeases = () =>
  new InMemoryExecutionLeaseRepository(storeClockOf(clock), context, new InMemoryDatabase());
const remoteLeases = () => new RemoteLeases(storeClockOf(clock), context, new InMemoryDatabase());
const inMemoryRecords = () => new InMemoryExecutionRecordRepository(clock, randomIdGenerator);
const sqliteLeases = () =>
  new SqliteExecutionLeaseRepository(connectionTo(":memory:"), storeClockOf(clock), context);
const sqliteRecords = () =>
  new SqliteExecutionRecordRepository(connectionTo(":memory:"), clock, context, randomIdGenerator);
const undeclaredRecords = () =>
  new TurnStoreRecordRepository(createSqliteTurnStore(":memory:", () => clock.now()));

const durable = (cls: Class<ExecutionIdStore>): readonly Provider[] => [
  provide(EXECUTION_ID_STORE, cls),
];

describe("#1614 leasesBesideRecords", () => {
  it.each([
    ["both in memory", inMemoryRecords, inMemoryLeases, [], true],
    ["both on SQLite", sqliteRecords, sqliteLeases, [], true],
    ["records on SQLite, leases in memory", sqliteRecords, inMemoryLeases, [], false],
    ["leases on a store of another kind", inMemoryRecords, remoteLeases, [], false],
    [
      "a cluster's leases, mirrored into the records' database",
      sqliteRecords,
      remoteLeases,
      durable(SqliteExecutionLeaseRepository),
      true,
    ],
    [
      "a cluster's leases, mirrored into another database",
      inMemoryRecords,
      remoteLeases,
      durable(SqliteExecutionLeaseRepository),
      false,
    ],
    ["records that declare no backend", undeclaredRecords, inMemoryLeases, [], false],
  ])("%s", (_what, records, leases, providers, isBeside) => {
    expect(leasesBesideRecords(providers, { records: records(), executionLeases: leases() })).toBe(
      isBeside,
    );
  });
});
