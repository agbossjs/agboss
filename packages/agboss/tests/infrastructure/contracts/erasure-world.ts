import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SQLOutputValue } from "node:sqlite";
import { randomIdGenerator } from "../../../src/infrastructure/clock.js";
import { LocalDiskFileRepository } from "../../../src/infrastructure/local-disk-file.repository.js";
import { SqliteA2ADirectMessageRepository } from "../../../src/infrastructure/sqlite/sqlite-a2a-direct-message.repository.js";
import { SqliteA2ATaskRepository } from "../../../src/infrastructure/sqlite/sqlite-a2a-task.repository.js";
import { SqliteCheckpointSaver } from "../../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { SqliteChildExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteExecutionHistoryRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-history.repository.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionRecordRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { SqliteExecutionTreeRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-tree.repository.js";
import { SqliteFencedEffectRepository } from "../../../src/infrastructure/sqlite/sqlite-fenced-effect.repository.js";
import { SqliteMeshRequestRepository } from "../../../src/infrastructure/sqlite/sqlite-mesh-request.repository.js";
import { SqliteOutboundCallRepository } from "../../../src/infrastructure/sqlite/sqlite-outbound-call.repository.js";
import { SqlitePausedExecutionRepository } from "../../../src/infrastructure/sqlite/sqlite-paused-execution.repository.js";
import type {
  ErasureContractTarget,
  ErasureWorld,
  RawRow,
} from "../../../src/testing/contracts/index.js";
import { connectionTo, temporarySqlitePath } from "./store-kinds.js";

/**
 * The core's SQLite stores as the target of the erasure contract (#1472): every store on one file, and every table of that
 * file (but the schema version's own) read as it is (a blob as its text), never through a store.
 */

const textOf = (value: SQLOutputValue): string => {
  if (value === null) return "";
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  return String(value);
};

/** Every row of every table of the connection's file. */
function rowsOf(database: ReturnType<typeof connectionTo>["database"]): readonly RawRow[] {
  const tables = database
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'agboss_schema'",
    )
    .all()
    .map((row) => String(row.name));
  return tables.flatMap((table) => {
    // FTS shadow tables are not ours; a virtual table the stores do not write is read all the same
    const rows = database.prepare(`SELECT * FROM "${table}"`).all();
    return rows.map((row) => ({
      collection: table,
      cells: Object.fromEntries(Object.entries(row).map(([name, value]) => [name, textOf(value)])),
    }));
  });
}

/** The files of a local-disk folder as raw rows: a `.bin` is a file's bytes, a `.json` its metadata (the completion marks are not files). */
function filesOf(folder: string): readonly RawRow[] {
  const found: RawRow[] = [];
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".bin"))
        found.push({ collection: "files", cells: { bytes: readFileSync(path).toString("utf8") } });
      else if (name.endsWith(".json"))
        found.push({ collection: "files", cells: { metadata: readFileSync(path, "utf8") } });
    }
  };
  walk(folder);
  return found;
}

/** The SQLite target: one file per test, and the local-disk file store beside it in the same temporary folder. */
export const sqliteErasureTarget = (): ErasureContractTarget => {
  let path = temporarySqlitePath();
  return {
    name: "SQLite",
    reset: () => {
      path = temporarySqlitePath();
    },
    world: ({ clock, storeClock, application }): ErasureWorld => {
      const connection = connectionTo(path);
      const folder = join(dirname(path), "files");
      mkdirSync(folder, { recursive: true });
      return {
        stores: {
          leases: new SqliteExecutionLeaseRepository(connection, storeClock, application),
          records: new SqliteExecutionRecordRepository(
            connection,
            clock,
            application,
            randomIdGenerator,
          ),
          pausedExecutions: new SqlitePausedExecutionRepository(connection, clock),
          executionTrees: new SqliteExecutionTreeRepository(connection),
          checkpointer: new SqliteCheckpointSaver(connection),
          meshRequests: new SqliteMeshRequestRepository(connection),
          a2aFiles: new LocalDiskFileRepository({ kind: "local-disk", directory: folder }),
          a2aTasks: new SqliteA2ATaskRepository(connection),
          a2aDirectMessages: new SqliteA2ADirectMessageRepository(connection),
          executionHistory: new SqliteExecutionHistoryRepository(connection),
          childQueue: new SqliteChildExecutionQueueRepository(connection, clock, application),
          fencedEffects: new SqliteFencedEffectRepository(connection, storeClock),
          outboundCalls: new SqliteOutboundCallRepository(connection, storeClock),
        },
        rawRows: () => Promise.resolve([...rowsOf(connection.database), ...filesOf(folder)]),
      };
    },
  };
};
