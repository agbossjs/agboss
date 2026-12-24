import { applicationContextOf } from "../../../src/flow/context/application-context.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { InMemoryScheduleRepository } from "../../../src/infrastructure/in-memory-schedule.repository.js";
import type { RootExecutionQueueRepository } from "../../../src/infrastructure/root-execution-queue.repository.js";
import type { ScheduleRepository } from "../../../src/infrastructure/schedule.repository.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { SqliteScheduleRepository } from "../../../src/infrastructure/sqlite/sqlite-schedule.repository.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { storeClockOf } from "../../helpers/store-clock.js";
import {
  applicationOn,
  connectionTo,
  temporarySqlitePath,
} from "../../infrastructure/contracts/store-kinds.js";

/** The stores a schedule's fire goes through (#1615), of both core kinds, on a clock that a test may set back. */

export class SetBackClock extends VirtualClock {
  #back = 0;

  override now(): Date {
    return new Date(super.now().getTime() - this.#back);
  }

  setBack(by: number): void {
    this.#back += by;
  }
}

export interface WorldStores {
  readonly schedules: ScheduleRepository;
  readonly queue: RootExecutionQueueRepository & Pick<ScheduleRepository, "eraseData">;
  readonly leases: ExecutionLeaseRepository;
}

export type StoreKind = "in-memory" | "SQLite";
export const STORE_KINDS: readonly StoreKind[] = ["in-memory", "SQLite"];

const context = applicationContextOf({
  ...{ name: "firing-world", version: "1.0.0", instanceId: "worker-1" },
  ...{ startedAt: new Date(0), profiles: ["test"] },
});

function inMemoryStores(clock: SetBackClock): WorldStores {
  const database = new InMemoryDatabase();
  const time = storeClockOf(clock);
  return {
    schedules: new InMemoryScheduleRepository(database, time),
    queue: new InMemoryRootExecutionQueueRepository(clock, context, database),
    leases: new InMemoryExecutionLeaseRepository(time, context, database),
  };
}

function sqliteStores(clock: SetBackClock): WorldStores {
  const path = temporarySqlitePath();
  const connection = connectionTo(path);
  const time = storeClockOf(clock);
  return {
    schedules: new SqliteScheduleRepository(connection, time),
    queue: new SqliteRootExecutionQueueRepository(connection, clock, applicationOn(path)),
    leases: new SqliteExecutionLeaseRepository(connection, time, applicationOn(path)),
  };
}

export const storesOf = (kind: StoreKind, clock: SetBackClock): WorldStores =>
  kind === "in-memory" ? inMemoryStores(clock) : sqliteStores(clock);
