import { readFileSync } from "node:fs";
import { resumedErasures, type SweepState } from "../../src/app/erase-data.js";
import { eraseActorIn } from "../../src/app/erase-actor.js";
import type { EraseSurface } from "../../src/app/erase-surface.js";
import type { EraseOptions, EraseReport } from "../../src/app/erase-types.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ActorKeyring } from "../../src/infrastructure/actor-keys.js";
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import type { ErasureTarget, StoreErasure } from "../../src/infrastructure/execution-erasure.js";
import { ExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import type { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { SqliteExecutionHistoryRepository } from "../../src/infrastructure/sqlite/sqlite-execution-history.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionRecordRepository } from "../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { SqlitePausedExecutionRepository } from "../../src/infrastructure/sqlite/sqlite-paused-execution.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";
import {
  applicationOn,
  connectionTo,
  temporarySqlitePath,
} from "../infrastructure/contracts/store-kinds.js";

/**
 * The stores of an actor erasure (#1471), built by hand on the in-memory defaults or on one SQLite file, with the
 * engine's surface over them: what the tests of `app.eraseData({ actorId })` and its faults run on.
 */

export const KEY = new ActorKeyring({ key: "anonymisation-key" });

export interface ActorBackend {
  readonly name: "in-memory" | "SQLite";
  readonly leases: ExecutionLeaseRepository;
  readonly pauses: PausedExecutionRepository;
  readonly history: ExecutionHistoryRepository;
  readonly records: ExecutionRecordRepository;
  readonly clock: VirtualClock;
  /** Tells each store that guards its writes the key ring (the key an application rotates to is bound the same way). */
  readonly bindKeyring: (keyring: ActorKeyring) => void;
  /** The pause store's own erasure of a scope (what `app.eraseData` asks of it). */
  readonly eraseData: (target: ErasureTarget) => Promise<StoreErasure>;
  /** The engine's surface over these stores; `keyring` and the job ids can be replaced. */
  readonly surface: (over?: Partial<EraseSurface>) => EraseSurface;
  /** Whether the whole file (and its journal) holds `text`; `undefined` in memory. */
  readonly fileHolds: (text: string) => boolean | undefined;
  /** The same stores over the same data, as another instance of the application would have them. */
  readonly connection: SqliteConnection | undefined;
  /** Drops the tenant's rewrites as they are stored (what a tenant's erasure of 0.1.2's first build left behind). */
  readonly dropRewrites: (tenantId: string) => void;
}

const context = (instanceId: string) =>
  applicationContextOf({
    name: "actor-application",
    version: "1.0.0",
    instanceId,
    startedAt: new Date(0),
    profiles: ["test"],
  });

let jobs = 0;
const surfaceOf =
  (stores: Pick<ActorBackend, "leases" | "pauses" | "history" | "records" | "clock">) =>
  (over: Partial<EraseSurface> = {}): EraseSurface => ({
    leases: stores.leases,
    stores: {
      records: stores.records,
      pausedExecutions: stores.pauses,
      executionHistory: stores.history,
    },
    control: undefined,
    // a wait moves the clock: nobody else does while a test awaits the request
    clock: {
      now: () => stores.clock.now(),
      monotonicNow: () => stores.clock.monotonicNow(),
      sleep: (delay) => stores.clock.advance(delay),
    },
    newJobId: () => `job-${String((jobs += 1))}`,
    keyring: KEY,
    ...over,
  });

export function inMemoryBackend(): ActorBackend {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const leases = new InMemoryExecutionLeaseRepository(
    storeClockOf(clock),
    context("instance-1"),
    database,
  );
  const pauses = new InMemoryPausedExecutionRepository(database);
  const history = new InMemoryExecutionHistoryRepository(database);
  const records = new InMemoryExecutionRecordRepository(clock, randomIdGenerator, database);
  for (const store of [pauses, history, records]) store.bindActorKeyring(KEY);
  const stores = { leases, pauses, history, records, clock };
  return {
    name: "in-memory",
    eraseData: (target) => pauses.eraseData(target),
    bindKeyring: (keyring) => {
      for (const store of [pauses, history, records]) store.bindActorKeyring(keyring);
    },
    ...stores,
    surface: surfaceOf(stores),
    fileHolds: () => undefined,
    connection: undefined,
    dropRewrites: (tenantId) => {
      database.actors.forgetTenant(tenantId);
    },
  };
}

export function sqliteBackend(): ActorBackend {
  const clock = new VirtualClock();
  const path = temporarySqlitePath();
  const connection = connectionTo(path);
  const leases = new SqliteExecutionLeaseRepository(
    connection,
    storeClockOf(clock),
    context("instance-1"),
  );
  const pauses = new SqlitePausedExecutionRepository(connection, clock);
  const history = new SqliteExecutionHistoryRepository(connection);
  const records = new SqliteExecutionRecordRepository(
    connection,
    clock,
    applicationOn(path),
    randomIdGenerator,
  );
  for (const store of [pauses, history, records]) store.bindActorKeyring(KEY);
  const stores = { leases, pauses, history, records, clock };
  return {
    name: "SQLite",
    eraseData: (target) => pauses.eraseData(target),
    bindKeyring: (keyring) => {
      for (const store of [pauses, history, records]) store.bindActorKeyring(keyring);
    },
    ...stores,
    surface: surfaceOf(stores),
    connection,
    dropRewrites: (tenantId) => {
      connection.database
        .prepare("DELETE FROM agboss_actor_rewrites WHERE tenant_id = ?")
        .run(tenantId);
    },
    fileHolds: (text) => {
      // no checkpoint here: what the engine leaves in the file and its journal is what a search finds
      const needle = Buffer.from(text);
      return [path, `${path}-wal`].some((file) => {
        try {
          return readFileSync(file).includes(needle);
        } catch {
          return false;
        }
      });
    },
  };
}

export const BACKENDS: readonly (() => ActorBackend)[] = [inMemoryBackend, sqliteBackend];

/** `app.eraseData({ actorId })` over the backend's stores. */
export const eraseActor = (
  backend: ActorBackend,
  selection: { readonly tenantId?: string; readonly actorId: string },
  options?: EraseOptions,
  over?: Partial<EraseSurface>,
): Promise<EraseReport> => eraseActorIn(backend.surface(over), selection, options);

/** One look of the recovery sweep over the backend's surface; its failures told to `told`. */
export const swept = (surface: EraseSurface, state: Partial<SweepState> = {}): Promise<number> =>
  resumedErasures(surface, {
    failed: new Map(),
    onFailure: () => undefined,
    isStopped: () => false,
    maxRetryPause: hours(6),
    ...state,
  });
