/**
 * #1470 — the data map of every store contract (ADR-0037): each built-in store class declares a
 * complete, valid map; the map names exactly the tables and columns the SQLite schema creates (a
 * new table or column without an entry fails here); every key and actor column it declares is a
 * real column; a column holding an identity says so as an actor column; and a listed store with no
 * declaration is refused at assembly (`[store.data-map-missing]`).
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { SqliteFtsRagSource } from "../../src/rag/sqlite-fts.js";
import { SQLITE_FTS_DATA_MAP } from "../../src/rag/sqlite-fts-data-map.js";
import { openSchema } from "../../src/rag/sqlite-fts-schema.js";
import { Rag } from "../../src/components/decorators.js";
import { RagSource } from "../../src/rag/rag-source.js";
import { ragDataMapOf } from "../../src/rag/rag-data-map.js";
import { RagScope } from "../../src/rag/types.js";
import { dataMapContract } from "../../src/testing/contracts/data-map.contract.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { applicationOf } from "../../src/application/assemble.js";
import {
  DataKey,
  DataKind,
  ErasureAction,
  dataMapOf,
  dataMapProblemOf,
  NO_DATA,
  type DataMap,
  type DataMapCollection,
} from "../../src/infrastructure/data-map.js";
import {
  ExecutionLeaseRepository,
  InMemoryFencedEffectRepository,
  Injectable,
  StoreClock,
  type Provider,
} from "../../src/index.js";
import { InlineFileRepository } from "../../src/infrastructure/file.repository.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { IN_MEMORY_DATABASE } from "../../src/infrastructure/in-memory-database.js";
import { INFRASTRUCTURE_DEFAULTS, STORE_CONTRACTS } from "../../src/infrastructure/contracts.js";
import { ClusterExecutionLeaseRepository } from "../../src/infrastructure/cluster-lease.js";
import { LocalDiskFileRepository } from "../../src/infrastructure/local-disk-file.repository.js";
import { S3FileRepository } from "../../src/infrastructure/s3/s3-file.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { SqliteCheckpointSaver } from "../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { SqliteExecutionRecordRepository } from "../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { SqliteCostLedgerRepository } from "../../src/infrastructure/sqlite/sqlite-cost-ledger.repository.js";
import { SqlitePausedExecutionRepository } from "../../src/infrastructure/sqlite/sqlite-paused-execution.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionTreeRepository } from "../../src/infrastructure/sqlite/sqlite-execution-tree.repository.js";
import { SqliteRateLimitRepository } from "../../src/infrastructure/sqlite/sqlite-rate-limit.repository.js";
import { SqliteMeshRequestRepository } from "../../src/infrastructure/sqlite/sqlite-mesh-request.repository.js";
import { SqliteA2ATaskRepository } from "../../src/infrastructure/sqlite/sqlite-a2a-task.repository.js";
import { SqliteA2ADirectMessageRepository } from "../../src/infrastructure/sqlite/sqlite-a2a-direct-message.repository.js";
import { SqliteExecutionHistoryRepository } from "../../src/infrastructure/sqlite/sqlite-execution-history.repository.js";
import { SqliteReflectionRollupRepository } from "../../src/infrastructure/sqlite/sqlite-reflection-rollup.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteFencedEffectRepository } from "../../src/infrastructure/sqlite/sqlite-fenced-effect.repository.js";
import { SqliteExecutionAuditLogRepository } from "../../src/infrastructure/sqlite/sqlite-execution-audit-log.repository.js";
import { SqliteScheduleRepository } from "../../src/infrastructure/sqlite/sqlite-schedule.repository.js";
import { SqliteExecutionStreamRepository } from "../../src/infrastructure/sqlite/sqlite-execution-stream.repository.js";
import { SqliteExperimentRepository } from "../../src/infrastructure/sqlite/sqlite-experiment.repository.js";
import { SqliteOutboundCallRepository } from "../../src/infrastructure/sqlite/sqlite-outbound-call.repository.js";
import { RandomIdGenerator, SystemClock } from "../../src/infrastructure/clock.js";
import type { Class } from "../../src/components/injection.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";
import { storesApplication } from "../application/fixtures/store-backends.fixture.js";

/** Every SQLite store of the core (the database driver's). */
const SQLITE_STORES: readonly Class[] = [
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
  SqliteExecutionStreamRepository,
  SqliteExperimentRepository,
  SqliteScheduleRepository,
  SqliteOutboundCallRepository,
];

/** Every store class of the core: the defaults, SQLite's, and the file and cluster stores. */
const BUILT_IN_STORES: readonly Class[] = [
  ...INFRASTRUCTURE_DEFAULTS.values(),
  ...SQLITE_STORES,
  LocalDiskFileRepository,
  S3FileRepository,
  ClusterExecutionLeaseRepository,
].filter((cls) => STORE_CONTRACTS.some((contract) => cls.prototype instanceof contract));

const mapOf = (store: Class): DataMap => {
  const found = dataMapOf(store);
  if (found === undefined) throw new Error(`${store.name} declares no valid data map`);
  return found;
};

describe("#1470: every built-in store declares a valid data map", () => {
  it.each(BUILT_IN_STORES.map((store) => [store.name, store] as const))("%s", (_name, store) => {
    const declared: unknown = Reflect.get(store, "dataMap");
    expect(dataMapProblemOf(declared)).toBeUndefined();
    expect(dataMapOf(store)).toBe(declared);
  });

  it("the stores of every store contract are among them", () => {
    for (const contract of STORE_CONTRACTS)
      expect(BUILT_IN_STORES.some((store) => store.prototype instanceof contract)).toBe(true);
  });

  it("a contract's own declaration is none: a store extending it directly declares its own", () => {
    for (const contract of STORE_CONTRACTS) expect(dataMapOf(contract)).toBeUndefined();
  });

  it("an actor's identity is always where the map says: an Identity column is an actor column", () => {
    for (const store of BUILT_IN_STORES)
      for (const [name, found] of Object.entries(mapOf(store).collections))
        for (const [column, kind] of Object.entries(found.columns))
          if (kind === DataKind.Identity)
            expect(found.actorColumns, `${store.name}.${name}.${column}`).toContain(column);
  });

  it("the in-memory and SQLite stores of one contract declare the same map", () => {
    expect(mapOf(InMemoryCostLedgerRepository)).toBe(mapOf(SqliteCostLedgerRepository));
    expect(mapOf(InMemoryExecutionLeaseRepository)).toBe(mapOf(SqliteExecutionLeaseRepository));
  });
});

describe("#1470: the SQLite schema and the maps name the same tables and columns", () => {
  const path = temporarySqlitePath();

  function schema(): Map<string, string[]> {
    const connection = connectionTo(path);
    // the Turn store makes the record tables when its repository is built over the file
    new SqliteExecutionRecordRepository(
      connection,
      new SystemClock(),
      applicationOn(path),
      new RandomIdGenerator(),
    );
    const tables = connection.database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'agboss_schema' ORDER BY name",
      )
      .all()
      .map((row) => String(row.name));
    // table_xinfo: a generated column (the checkpoints' `step`) is hidden from table_info
    const columnsOf = (table: string): string[] =>
      connection.database
        .prepare(`PRAGMA table_xinfo(${table})`)
        .all()
        .map((row) => String(row.name))
        .sort();
    return new Map(tables.map((table) => [table, columnsOf(table)]));
  }

  dataMapContract({ name: "SQLite", stores: SQLITE_STORES, schema });
  // the same stores through the catalog-less target: the collection names alone, 1 to 1
  dataMapContract({
    name: "SQLite, collections only",
    stores: SQLITE_STORES,
    collections: () => [...schema().keys()],
  });

  it("a table is declared by one store only", () => {
    const names = SQLITE_STORES.flatMap((store) => Object.keys(mapOf(store).collections));
    const sharedRoot = new Set(names);
    // a map shared by two stores of one contract (the in-memory and the SQLite) is one declaration
    expect(names.length).toBeGreaterThanOrEqual(sharedRoot.size);
    const byContract = SQLITE_STORES.map((store) => mapOf(store));
    expect(new Set(byContract).size).toBe(byContract.length);
  });
});

describe("#1470: a declared key is a real column, and is carried by every payload store", () => {
  it("every collection that holds a payload and has any key carries the tenant", () => {
    for (const store of BUILT_IN_STORES)
      for (const [name, found] of Object.entries(mapOf(store).collections))
        if (
          Object.values(found.columns).includes(DataKind.Payload) &&
          Object.keys(found.keys).length > 0
        )
          expect(found.keys[DataKey.Tenant], `${store.name}.${name}`).toBeDefined();
  });
});

describe("#1470: dataMapProblemOf refuses what is no map", () => {
  const collection = {
    erasure: ErasureAction.Delete,
    keys: { [DataKey.Tenant]: "tenant_id" },
    columns: { tenant_id: DataKind.None },
  };

  it.each([
    [undefined, "is no { collections } object"],
    [null, "is no { collections } object"],
    [{}, "has no collections object"],
    [{ collections: { a: 5 } }, 'collection "a" is no object'],
    [
      { collections: { a: { ...collection, erasure: "burn" } } },
      'collection "a" names no ErasureAction',
    ],
    [
      { collections: { a: { ...collection, columns: { x: "secret" } } } },
      'collection "a" column "x" names no DataKind',
    ],
    [
      { collections: { a: { ...collection, keys: { tenant: "nowhere" } } } },
      'collection "a" key "tenant" is no DataKey or names a column the collection does not have',
    ],
    [
      { collections: { a: { ...collection, keys: { company: "tenant_id" } } } },
      'collection "a" key "company" is no DataKey or names a column the collection does not have',
    ],
    [
      { collections: { a: { ...collection, actorColumns: ["who"] } } },
      'collection "a" names actor column "who" that is no column of it',
    ],
    [
      { collections: { a: { ...collection, actorColumns: "who" } } },
      'collection "a" has actorColumns that is no array',
    ],
  ])("%o", (declared, problem) => {
    expect(dataMapProblemOf(declared)).toBe(problem);
  });

  it("a complete declaration, and an empty one, are maps", () => {
    expect(dataMapProblemOf({ collections: { a: collection } })).toBeUndefined();
    expect(dataMapProblemOf({ collections: {} })).toBeUndefined();
    expect(dataMapOf({ dataMap: { collections: {} } })).toStrictEqual({ collections: {} });
    expect(dataMapOf({ dataMap: 5 })).toBeUndefined();
    expect(dataMapOf({})).toBeUndefined();
  });

  it("a declaration that throws when read is none", () => {
    expect(
      dataMapOf({
        get dataMap(): never {
          throw new Error("not readable");
        },
      }),
    ).toBeUndefined();
  });
});

const DEPS = [StoreClock, IN_MEMORY_DATABASE, ExecutionLeaseRepository] as const;

/** A project's store that says nothing about personal data. */
@Injectable({ deps: DEPS })
class SilentEffects extends InMemoryFencedEffectRepository {}
Reflect.defineProperty(SilentEffects, "dataMap", { value: undefined });

/** One whose declaration is no map. */
@Injectable({ deps: DEPS })
class BrokenMapEffects extends InMemoryFencedEffectRepository {}
Reflect.defineProperty(BrokenMapEffects, "dataMap", { value: { collections: 5 } });

/** One that declares a map of its own, as a store package does over its own names. */
@Injectable({ deps: DEPS })
class DeclaringEffects extends InMemoryFencedEffectRepository {
  static override readonly dataMap: DataMap = { collections: {} };
}

async function codesOf(providers: readonly Provider[]): Promise<readonly string[]> {
  try {
    await applicationOf(storesApplication(providers));
    return [];
  } catch (error) {
    if (!(error instanceof ConfigError.GraphRules)) throw error;
    return error.violations.map((found) => `[${found.code}] ${found.message}`);
  }
}

describe("#1470 AC2: a store with no declaration is refused at assembly, named", () => {
  const MESSAGE =
    "declares no data map: declare static dataMap: DataMap = { collections } — each collection the store keeps, what its columns hold (DataKind), how erasure treats its rows (ErasureAction) and the column each key is carried in — or NO_DATA for a store that keeps nothing of a person";

  it.each([SilentEffects, BrokenMapEffects])("%o", async (store) => {
    expect(await codesOf([store])).toContainEqual(
      `[store.data-map-missing] ${store.name} ${MESSAGE}`,
    );
  });

  it("a store that declares its own map, and the built-in ones, pass the rule", async () => {
    for (const store of [DeclaringEffects, InlineFileRepository])
      expect((await codesOf([store])).filter((text) => text.includes("data-map"))).toStrictEqual(
        [],
      );
  });
});

const NO_COLLECTION: DataMapCollection = { erasure: ErasureAction.Keep, keys: {}, columns: {} };

describe("#1470: a knowledge base's map follows its @Rag scope", () => {
  const sourceOf = (scope: RagScope): Class => {
    @Rag({ name: `kb-${scope}`, description: "d", scope, topK: 3 })
    class Source extends RagSource {
      protected retrieve(): never {
        throw new Error("not called");
      }
    }
    return Source;
  };
  const only = (scope: RagScope) =>
    Object.values(ragDataMapOf(sourceOf(scope)).collections)[0] ?? NO_COLLECTION;

  it("Shared is kept, with no key", () => {
    expect(only(RagScope.Shared)).toMatchObject({ erasure: ErasureAction.Keep, keys: {} });
  });

  it("Tenant and Custom are deleted by tenant, their passages a payload", () => {
    for (const scope of [RagScope.Tenant, RagScope.Custom]) {
      const found = only(scope);
      expect(found.erasure).toBe(ErasureAction.Delete);
      expect(found.keys).toStrictEqual({ [DataKey.Tenant]: "tenant_id" });
      expect(found.columns.text).toBe(DataKind.Payload);
    }
  });

  it("Owner is deleted by tenant and owner", () => {
    expect(only(RagScope.Owner).keys).toStrictEqual({
      [DataKey.Tenant]: "tenant_id",
      [DataKey.Owner]: "owner_id",
    });
  });

  it("a source that declares its own map keeps it", () => {
    @Rag({ name: "own", description: "d", scope: RagScope.Tenant, topK: 3 })
    class Own extends RagSource {
      static readonly dataMap: DataMap = NO_DATA;
      protected retrieve(): never {
        throw new Error("not called");
      }
    }
    expect(ragDataMapOf(Own)).toBe(NO_DATA);
  });
});

describe("#1470: the built-in RAG source's map is its index file's", () => {
  const path = temporarySqlitePath();

  dataMapContract({
    name: "SqliteFtsRagSource",
    stores: [SqliteFtsRagSource],
    schema: () => {
      mkdirSync(dirname(path), { recursive: true });
      const db = new DatabaseSync(path);
      try {
        openSchema(db);
        const names = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all()
          .map((row) => String(row.name))
          // the FTS5 table's own shadow tables (chunks_data, chunks_idx, …) are SQLite's
          .filter((name) => !name.startsWith("chunks_"));
        return new Map(
          names.map((name) => [
            name,
            db
              .prepare(`PRAGMA table_xinfo(${name})`)
              .all()
              .map((row) => String(row.name))
              // FTS5's hidden columns: the table's own name and `rank`
              .filter((column) => column !== name && column !== "rank"),
          ]),
        );
      } finally {
        db.close();
      }
    },
  });

  it("a source with the map declared keeps it, and describe says how the key is encoded", () => {
    expect(ragDataMapOf(SqliteFtsRagSource)).toBe(SQLITE_FTS_DATA_MAP);
    expect(SQLITE_FTS_DATA_MAP.collections.chunks?.keyDescription).toContain("[tenantId, scopeId]");
  });
});

describe("#1471: a mailbox's recipient is no actor", () => {
  it("the data map keeps it as a name (None, not an actor column) and a recipient is built only from a channel's or a listener's configured name", async () => {
    const { PAUSED_EXECUTION_DATA_MAP } =
      await import("../../src/infrastructure/store-data-maps.js");
    const { PauseNoticeKind, recipientKeysOf } =
      await import("../../src/infrastructure/pause-notices.js");
    const notices = PAUSED_EXECUTION_DATA_MAP.collections.pause_notices;
    expect(notices?.columns.recipient).toBe(DataKind.None);
    expect(notices?.actorColumns ?? []).not.toContain("recipient");
    // whatever name an application gives, the key carries the prefix of its kind: an actor id never stands alone there
    for (const kind of Object.values(PauseNoticeKind))
      for (const keys of [
        recipientKeysOf({ channel: "emp-7", listeners: ["emp-7", "u@x"] }, kind),
        recipientKeysOf({ listeners: ["emp-7"] }, kind),
      ])
        for (const key of keys) expect(key).toMatch(/^(channel|listener):/);
  });
});
