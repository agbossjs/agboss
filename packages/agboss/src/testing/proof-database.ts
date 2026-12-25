import type { DatabaseSync } from "node:sqlite";
import { Injectable } from "../components/decorators.js";
import { secret } from "../environments/secret.js";
import { StoreClock } from "../infrastructure/clock.js";
import { IN_MEMORY_DATABASE, type InMemoryDatabase } from "../infrastructure/in-memory-database.js";
import { SqliteConnection } from "../infrastructure/sqlite/sqlite-connection.js";
import { openSqliteDatabase } from "../infrastructure/sqlite/sqlite-open.js";
import { sharedMemorySettings } from "../infrastructure/sqlite/sqlite-shared-memory.js";
import { DatabaseStorage } from "../storage/storage-decorators.js";
import { SqliteDriver } from "../storage/drivers.js";
import type { ResolvedSettings } from "../storage/settings.js";
import { hours } from "../units/index.js";

/**
 * The SQLite database of a proof with no test (#1625): in memory, a new one for each run, shared by the instances of the
 * run. A project's own repository on the framework's `SqliteConnection` works on it as on the application's file.
 */

const NO_TABLE = /^no such table: \S+$/u;

/** `database` for the instances of a run: none closes it, and its error for a table nobody made says where one can come from. */
const sharedByRun = (database: DatabaseSync): DatabaseSync =>
  new Proxy(database, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      // an instance that stops closes its connection; the one that took over goes on
      if (property === "close") return () => undefined;
      return (...args: unknown[]): unknown => {
        try {
          return Reflect.apply(value, target, args) as unknown;
        } catch (error) {
          if (error instanceof Error && NO_TABLE.test(error.message))
            error.message += ` — a proof with no test runs on an empty SQLite database in memory: it has the tables a component makes when it is constructed (SqliteConnection.ensureSchema or startupWork), not those of a migration run outside the application. Make the table there, or write a test of the workflow`;
          throw error;
        }
      };
    },
  });

/** The database of each run, by the rows of its in-memory stores: those are the run's own too. */
const settingsOfRuns = new WeakMap<InMemoryDatabase, ResolvedSettings>();

function settingsOf(run: InMemoryDatabase): ResolvedSettings {
  const known = settingsOfRuns.get(run);
  if (known !== undefined) return known;
  const made = sharedMemorySettings(sharedByRun(openSqliteDatabase(":memory:")));
  settingsOfRuns.set(run, made);
  return made;
}

/** The connection a proof gives whoever injects `SqliteConnection`. */
@Injectable({ deps: [IN_MEMORY_DATABASE, StoreClock] })
export class ProofSqliteConnection extends SqliteConnection {
  constructor(run: InMemoryDatabase, storeClock: StoreClock) {
    super(settingsOf(run), storeClock);
  }
}

/** The stores of a workflow that writes through the connection: an effect and its row commit in one transaction. */
@DatabaseStorage({
  name: "proof-database-storage",
  description: "Every store in the proof's SQLite database in memory",
  driver: SqliteDriver({ path: ":memory:" }),
  auditLogTtl: hours(24),
  ledgerEntriesTtl: hours(24),
  // named, not read: a test's instances have a key of their own
  idempotencySecret: secret("AGBOSS_IDEMPOTENCY_SECRET"),
})
export class ProofDatabaseStorage {}
