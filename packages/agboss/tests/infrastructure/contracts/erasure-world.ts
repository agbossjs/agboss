import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SQLOutputValue } from "node:sqlite";
import { randomIdGenerator } from "../../../src/infrastructure/clock.js";
import {
  ClusterExecutionLeaseRepository,
  type ClusterLeaseCoordinator,
} from "../../../src/infrastructure/cluster-lease.js";
import { InMemoryCluster } from "../../../src/infrastructure/in-memory-cluster-lease.js";
import {
  DataKey,
  DataKind,
  ErasureAction,
  type DataMap,
} from "../../../src/infrastructure/data-map.js";
import type { FileRepository } from "../../../src/infrastructure/file.repository.js";
import { LocalDiskFileRepository } from "../../../src/infrastructure/local-disk-file.repository.js";
import { SqliteA2ADirectMessageRepository } from "../../../src/infrastructure/sqlite/sqlite-a2a-direct-message.repository.js";
import { SqliteA2ATaskRepository } from "../../../src/infrastructure/sqlite/sqlite-a2a-task.repository.js";
import { SqliteCheckpointSaver } from "../../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { SqliteReflectionRollupRepository } from "../../../src/infrastructure/sqlite/sqlite-reflection-rollup.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { SqliteChildExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteExecutionHistoryRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-history.repository.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionRecordRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { SqliteScheduleRepository } from "../../../src/infrastructure/sqlite/sqlite-schedule.repository.js";
import { SqliteExecutionStreamRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-stream.repository.js";
import { SqliteExperimentRepository } from "../../../src/infrastructure/sqlite/sqlite-experiment.repository.js";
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
import { connectionTo, preparedSqlitePath, withoutDiskSync } from "./store-kinds.js";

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
export const sqliteErasureTarget = (
  /** The file store over the world's folder, when it is not the folder store itself (#1400). */
  filesIn: (directory: string) => FileRepository = (directory) =>
    new LocalDiskFileRepository({ kind: "local-disk", directory }),
): ErasureContractTarget => {
  let path = preparedSqlitePath();
  return {
    name: "SQLite",
    reset: () => {
      path = preparedSqlitePath();
    },
    world: ({ clock, storeClock, application }): ErasureWorld => {
      const connection = withoutDiskSync(connectionTo(path));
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
          a2aFiles: filesIn(folder),
          a2aTasks: new SqliteA2ATaskRepository(connection),
          a2aDirectMessages: new SqliteA2ADirectMessageRepository(connection),
          executionHistory: new SqliteExecutionHistoryRepository(connection),
          childQueue: new SqliteChildExecutionQueueRepository(connection, clock, application),
          rootQueue: new SqliteRootExecutionQueueRepository(connection, storeClock, application),
          reflectionRollups: new SqliteReflectionRollupRepository(connection),
          executionStreams: new SqliteExecutionStreamRepository(connection),
          experiments: new SqliteExperimentRepository(connection),
          schedules: new SqliteScheduleRepository(connection, storeClock),
          fencedEffects: new SqliteFencedEffectRepository(connection, storeClock),
          outboundCalls: new SqliteOutboundCallRepository(connection, storeClock),
        },
        snapshotSweep: {
          declined:
            "SQLite reads the queues and removes in one synchronous BEGIN IMMEDIATE transaction",
        },
        rawRows: () => Promise.resolve([...rowsOf(connection.database), ...filesOf(folder)]),
        damageOutboundCall: ({ tenantId, rootExecutionId, name }, record) => {
          connection.database
            .prepare(
              "UPDATE outbound_calls SET record = ? WHERE tenant_id = ? AND root_execution_id = ? AND name = ?",
            )
            .run(record, tenantId, rootExecutionId, name);
          return Promise.resolve();
        },
      };
    },
  };
};

const TREE_KEYS = { [DataKey.Tenant]: "tenant_id", [DataKey.Root]: "root_execution_id" } as const;

/**
 * A cluster lease store shaped as a store package's (#1596, `RedisExecutionLeaseRepository`): its own data map says what the
 * cluster holds — a lease per tree, no person's data, and the cache of the tree's pushed pause, whose free-text reason an
 * erasure clears (#1601, Redis's `lease-marks`) — and nothing of the database's rows, which the contract takes from
 * `databaseDataMap()`.
 */
export class ClusterOnlyLeases extends ClusterExecutionLeaseRepository {
  static override readonly dataMap: DataMap = {
    collections: {
      cluster_leases: {
        erasure: ErasureAction.Keep,
        keys: TREE_KEYS,
        columns: {
          tenant_id: DataKind.None,
          root_execution_id: DataKind.None,
          counter: DataKind.None,
        },
      },
      cluster_lease_marks: {
        erasure: ErasureAction.ClearField,
        keys: TREE_KEYS,
        columns: {
          tenant_id: DataKind.None,
          root_execution_id: DataKind.None,
          pause_mode: DataKind.None,
          pause_reason: DataKind.Payload,
        },
      },
    },
  };
}

/**
 * What the in-memory cluster keeps, as raw rows (#1601): a lease row per tree, and the cached pause of a tree pushed one —
 * its reason as it is, the empty text once the cluster dropped it.
 */
export function clusterRowsOf(cluster: InMemoryCluster): readonly RawRow[] {
  return cluster.keptRows().flatMap(({ tenantId, rootExecutionId, counter, pause }) => {
    const keys = { tenant_id: tenantId, root_execution_id: rootExecutionId };
    const lease: RawRow = {
      collection: "cluster_leases",
      cells: { ...keys, counter: String(counter) },
    };
    if (pause === undefined) return [lease];
    const marks: RawRow = {
      collection: "cluster_lease_marks",
      cells: { ...keys, pause_mode: pause.mode, pause_reason: pause.reason ?? "" },
    };
    return [lease, marks];
  });
}

/**
 * #1596: the core's cluster lease store as a target of the erasure contract — `ClusterExecutionLeaseRepository` over the
 * in-memory cluster double and the SQLite lease store of the same file, every other store as `sqliteErasureTarget`'s. The
 * fence rows the cluster store hands to the database (a pending directive, a pause reason, the erasure's marks) are the
 * file's `agboss_tree_fences`, swept with the rest of it, and declared by the SQLite store's data map only: the cluster
 * store declares what the cluster holds (`ClusterOnlyLeases`). `leasesOf` builds the cluster store (a sabotage's own).
 */
export const sqliteClusterErasureTarget = (
  leasesOf: (
    coordinator: ClusterLeaseCoordinator,
    database: SqliteExecutionLeaseRepository,
  ) => ClusterExecutionLeaseRepository = (coordinator, database) =>
    new ClusterOnlyLeases(coordinator, database),
): ErasureContractTarget => {
  const real = sqliteErasureTarget();
  return {
    ...real,
    name: "SQLite with a cluster lease store",
    world: async (context) => {
      const world = await real.world(context);
      const cluster = new InMemoryCluster(() => context.clock.now());
      const database = world.stores.leases as SqliteExecutionLeaseRepository;
      return {
        ...world,
        stores: {
          ...world.stores,
          leases: leasesOf(cluster.coordinatorOf(context.instanceId), database),
        },
        // the file's rows and the cluster's (#1601): a reason the cluster keeps after an erasure is found there
        rawRows: async () => [...(await world.rawRows()), ...clusterRowsOf(cluster)],
      };
    },
  };
};
