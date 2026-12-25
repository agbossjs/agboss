import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bytes } from "../units/index.js";
import type { EnvRef } from "../environments/env-ref.js";
import { migratedSqlite } from "./sqlite-migrate.js";
import { inspectedSqliteSchema } from "./sqlite-schema-report.js";
import { InMemoryFileRepository } from "../infrastructure/in-memory-file.repository.js";
import { LocalDiskFileRepository } from "../infrastructure/local-disk-file.repository.js";
import { SqliteA2ADirectMessageRepository } from "../infrastructure/sqlite/sqlite-a2a-direct-message.repository.js";
import { SqliteA2ATaskRepository } from "../infrastructure/sqlite/sqlite-a2a-task.repository.js";
import { SqliteCheckpointSaver } from "../infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { SqliteChildExecutionQueueRepository } from "../infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteReflectionRollupRepository } from "../infrastructure/sqlite/sqlite-reflection-rollup.repository.js";
import { SqliteRootExecutionQueueRepository } from "../infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { SqliteCostLedgerRepository } from "../infrastructure/sqlite/sqlite-cost-ledger.repository.js";
import {
  SqliteExecutionAuditLogRepository,
  SqliteExecutionLeaseRepository,
} from "../infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteScheduleRepository } from "../infrastructure/sqlite/sqlite-schedule.repository.js";
import { SqliteExecutionStreamRepository } from "../infrastructure/sqlite/sqlite-execution-stream.repository.js";
import { SqliteExperimentRepository } from "../infrastructure/sqlite/sqlite-experiment.repository.js";
import { SqliteExecutionHistoryRepository } from "../infrastructure/sqlite/sqlite-execution-history.repository.js";
import { SqliteExecutionRecordRepository } from "../infrastructure/sqlite/sqlite-execution-record.repository.js";
import { SqliteExecutionTreeRepository } from "../infrastructure/sqlite/sqlite-execution-tree.repository.js";
import { SqliteFencedEffectRepository } from "../infrastructure/sqlite/sqlite-fenced-effect.repository.js";
import { SqliteMeshRequestRepository } from "../infrastructure/sqlite/sqlite-mesh-request.repository.js";
import { SqliteOutboundCallRepository } from "../infrastructure/sqlite/sqlite-outbound-call.repository.js";
import { SqlitePausedExecutionRepository } from "../infrastructure/sqlite/sqlite-paused-execution.repository.js";
import { SqliteRateLimitRepository } from "../infrastructure/sqlite/sqlite-rate-limit.repository.js";
import {
  defineStorageDriver,
  StorageRole,
  type DatabaseDriver,
  type ObjectDriver,
} from "./storage-driver.js";

/**
 * The drivers the core ships (#1321): `SqliteDriver` for a database, `S3Driver`, `LocalDiskDriver` and
 * `InMemoryObjectDriver` for files. `@agboss/postgres`, `@agboss/mongodb` and `@agboss/redis` ship
 * theirs (`PostgresDriver`, `MongoDriver`, `RedisDriver`) with `defineStorageDriver`.
 */

/** `SqliteDriver({ path })` options. */
export interface SqliteDriverOptions {
  /** The database file; its folder is created. */
  readonly path: string | EnvRef<string>;
  /**
   * The largest file that an erasure rewrites (`VACUUM`), 256 MB by default. SQLite can leave a copy of an erased row in the unused
   * part of a page; only a rewrite removes it. It takes about 0.6 s per 100 MB on a fast SSD and up to ten times that on a slow disk;
   * meanwhile this process does nothing else, and another process's write waits, for 20 s at most: then it fails with
   * `StoreError.LockTimeout`. So allow no more than your disk rewrites well within 20 s. It needs
   * free space of up to twice the file. An erasure on a larger file ends as `completed-with-residue` and names the file. `0`: never
   * rewrite, so every erasure on the file ends that way.
   */
  readonly maxErasureRewrite?: Bytes | undefined;
}

/** Every SQLite store, over the one connection of the database storage. */
export const SQLITE_STORES = [
  SqliteCheckpointSaver,
  SqliteExecutionRecordRepository,
  SqliteCostLedgerRepository,
  SqlitePausedExecutionRepository,
  SqliteExecutionLeaseRepository,
  SqliteExecutionTreeRepository,
  SqliteRateLimitRepository,
  SqliteMeshRequestRepository,
  SqliteA2ATaskRepository,
  SqliteA2ADirectMessageRepository,
  SqliteExecutionHistoryRepository,
  SqliteChildExecutionQueueRepository,
  SqliteRootExecutionQueueRepository,
  SqliteReflectionRollupRepository,
  SqliteFencedEffectRepository,
  SqliteExecutionAuditLogRepository,
  SqliteOutboundCallRepository,
  SqliteExecutionStreamRepository,
  SqliteExperimentRepository,
  SqliteScheduleRepository,
] as const;

const sqlite = (
  path: string | EnvRef<string> | (() => string),
  describes: string,
  options: Pick<SqliteDriverOptions, "maxErasureRewrite"> = {},
): DatabaseDriver => {
  const settings: Record<string, unknown> = { kind: "sqlite", ...options };
  if (typeof path === "function") {
    // the file is the process's own, not a place the operator chose: an isolated worker is handed it
    settings.isTemporary = true;
    // a getter: the file is made once, by the first instance that resolves the settings
    Object.defineProperty(settings, "path", { enumerable: true, get: path });
  } else settings.path = path;
  return defineStorageDriver({
    role: StorageRole.Database,
    backend: "sqlite",
    describes,
    settings: settings as { readonly kind: string },
    inspectSchema: (resolved) => inspectedSqliteSchema(resolved.path),
    migrate: (resolved, options) => migratedSqlite(resolved.path, options),
    providers: SQLITE_STORES,
    leaseStore: SqliteExecutionLeaseRepository,
    coordinationStores: [
      SqliteExecutionLeaseRepository,
      SqliteChildExecutionQueueRepository,
      SqliteRateLimitRepository,
    ],
  });
};

/** The temporary folders made for `SqliteDriver.inMemory()`: removed when the process ends. */
const temporary: string[] = [];
let isCleaning = false;

/** The file an isolated worker's process shares with the instance that forked it (#1286b), set by `adoptTemporaryFile`. */
let adopted: string | undefined;

/**
 * In the fork of an isolated worker: every `SqliteDriver.inMemory()` of this process is the supervisor's
 * temporary file, so that the fork and its supervisor read one database (#1286b).
 */
export function adoptTemporaryFile(path: string): void {
  adopted = path;
}

function temporaryFile(): string {
  if (adopted !== undefined) return adopted;
  const folder = mkdtempSync(join(tmpdir(), "agboss-sqlite-"));
  temporary.push(folder);
  if (!isCleaning) {
    isCleaning = true;
    process.once("exit", () => {
      for (const each of temporary) rmSync(each, { recursive: true, force: true });
    });
  }
  return join(folder, "agboss.db");
}

/**
 * The database in a SQLite file (`node:sqlite`): every store of the application on one connection;
 * two instances open two connections to one file.
 */
export function SqliteDriver(options: SqliteDriverOptions): DatabaseDriver {
  const { path, maxErasureRewrite } = options;
  return sqlite(
    path,
    typeof path === "string" ? `sqlite ${path}` : `sqlite (${path.variable})`,
    maxErasureRewrite === undefined ? {} : { maxErasureRewrite },
  );
}

/**
 * A SQLite database in a temporary file, shared by every instance made from this driver — a test's
 * second instance, `recoverApp()` — and removed when the process ends. Not for production: it does
 * not outlive the process.
 */
SqliteDriver.inMemory = (): DatabaseDriver => {
  let file: string | undefined;
  return sqlite(() => (file ??= temporaryFile()), "sqlite (a temporary file)");
};

/** `LocalDiskDriver({ directory })` options. */
export interface LocalDiskDriverOptions {
  /** The folder the files are kept in (one host). */
  readonly directory: string | EnvRef<string>;
}

/** The files in a folder of one host: a single-host store. */
export function LocalDiskDriver(options: LocalDiskDriverOptions): ObjectDriver {
  const { directory } = options;
  return defineStorageDriver({
    role: StorageRole.Objects,
    backend: "local-disk",
    describes: `local disk ${typeof directory === "string" ? directory : `(${directory.variable})`}`,
    settings: { kind: "local-disk", directory },
    providers: [LocalDiskFileRepository],
  });
}

/** The files in memory: lost with the process, not shared by instances. For tests. */
export function InMemoryObjectDriver(): ObjectDriver {
  return defineStorageDriver({
    role: StorageRole.Objects,
    backend: "in-memory",
    describes: "in memory",
    settings: { kind: "in-memory" },
    providers: [InMemoryFileRepository],
  });
}
