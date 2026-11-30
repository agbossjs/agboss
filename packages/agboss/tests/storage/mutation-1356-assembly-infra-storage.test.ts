/**
 * #1356 (shard `assembly-infra`): the storage assembly and its rules (`storage-assembly.ts`, `storage-rules.ts`,
 * `storage-secret-rules.ts`, `ttl-problem.ts`) called directly, on stub drivers: what each slot, driver, ttl, key and listed
 * provider is refused for, and exactly what the container is given.
 */
import { describe, expect, it } from "vitest";
import { provide, type Class } from "../../src/components/injection.js";
import { shownValueOf } from "../../src/core/shown-value.js";
import { env, secret } from "../../src/environments/index.js";
import { EXECUTION_ID_STORE } from "../../src/infrastructure/execution-id-store.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { IdGenerator } from "../../src/infrastructure/clock.js";
import { Logger } from "../../src/infrastructure/logger.js";
import { FileRedactor } from "../../src/files/file-redactor.js";
import { FileTranscriber } from "../../src/files/file-transcriber.js";
import {
  assembledStorageOf,
  classOf,
  declaredOf,
  declaredOptionsOf,
  driverOf,
  resolvedStorageOf,
  storageLinesOf,
  storageOwnedClassesOf,
  storageProvidersOf,
  storageRetentionsOf,
  withStorageProviders,
} from "../../src/storage/storage-assembly.js";
import {
  ClusterStorage,
  DatabaseStorage,
  ObjectStorage,
} from "../../src/storage/storage-decorators.js";
import { defineStorageDriver, StorageRole } from "../../src/storage/storage-driver.js";
import { storageViolations } from "../../src/storage/storage-rules.js";
import { secretViolations } from "../../src/storage/storage-secret-rules.js";
import { ttlProblemOf } from "../../src/storage/ttl-problem.js";
import { Ttl, days, hours, seconds } from "../../src/units/index.js";
import { SqliteCostLedgerRepository } from "../../src/index.js";

class StoreA {
  readonly isStub = true;
}
class StoreB {
  readonly isStub = true;
}
class StoreC {
  readonly isStub = true;
}
class StoreD {
  readonly isStub = true;
}
class LeaseStore {
  readonly isStub = true;
}

const driverFor = (role: StorageRole, extra: Record<string, unknown> = {}) =>
  defineStorageDriver({
    role,
    backend: "stub-backend",
    describes: "a stub",
    settings: { kind: "stub" },
    providers: [],
    ...extra,
  });

const OPTIONS = { auditLogTtl: days(90), ledgerEntriesTtl: days(30) } as const;

const database = (
  more: Record<string, unknown> = {},
  driver = driverFor(StorageRole.Database),
): Class => {
  @DatabaseStorage({ ...OPTIONS, driver: driver as never, ...more })
  class MainDatabase {
    readonly isStub = true;
  }
  return MainDatabase;
};
const cluster = (driver = driverFor(StorageRole.Cluster)): Class => {
  @ClusterStorage({ driver: driver as never })
  class MainCluster {
    readonly isStub = true;
  }
  return MainCluster;
};
const objects = (driver = driverFor(StorageRole.Objects)): Class => {
  @ObjectStorage({ driver: driver as never })
  class MainObjects {
    readonly isStub = true;
  }
  return MainObjects;
};

const APP = "stored-application";
const codes = (found: readonly { code: string }[]) => found.map((one) => one.code);
const violationsOf = (storage: unknown, more: Record<string, unknown> = {}) =>
  storageViolations(APP, { storage, ...more });

describe("#1356: the slots of `storage`", () => {
  it("no storage, no violation", () => {
    expect(storageViolations(APP, {})).toEqual([]);
  });

  it("names a storage with no database", () => {
    expect(violationsOf({})).toEqual([
      {
        code: "storage.database-required",
        message: `${APP}'s storage names no database — storage: { database: AppDatabaseStorage }, or the class itself`,
        nodes: [APP],
      },
    ]);
  });

  it("names a slot that holds no decorated class, by its name or kind", () => {
    class Plain {
      readonly isStub = true;
    }
    const anonymous = [
      class {
        readonly isStub = true;
      },
    ][0];

    expect(violationsOf({ database: Plain, cluster: 5, objects: anonymous })).toEqual([
      {
        code: "storage.not-a-storage",
        message: `Plain in ${APP}'s storage.database has no @DatabaseStorage({ driver }) decorator`,
        nodes: [APP],
      },
      {
        code: "storage.not-a-storage",
        message: `number in ${APP}'s storage.cluster has no @ClusterStorage({ driver }) decorator`,
        nodes: [APP],
      },
      {
        code: "storage.not-a-storage",
        message: `(anonymous class) in ${APP}'s storage.objects has no @ObjectStorage({ driver }) decorator`,
        nodes: [APP],
      },
    ]);
  });

  it("a decorated class in a slot of another role is refused too", () => {
    expect(codes(violationsOf({ database: database(), cluster: database() }))).toEqual([
      "storage.not-a-storage",
    ]);
  });

  it("the three decorated components pass", () => {
    expect(
      violationsOf({
        database: database(),
        cluster: cluster(),
        objects: objects(),
      }),
    ).toEqual([expect.objectContaining({ code: "storage.cluster-needs-durable-lease-store" })]);
    expect(
      violationsOf({
        database: database({}, driverFor(StorageRole.Database, { leaseStore: LeaseStore })),
        cluster: cluster(),
        objects: objects(),
      }),
    ).toEqual([]);
    expect(violationsOf(database())).toEqual([]);
  });
});

describe("#1356: the drivers and the cluster", () => {
  it("names a driver that is none made for the role", () => {
    const Wrong = database({}, driverFor(StorageRole.Cluster));
    const Raw = database({}, {} as never);

    expect(violationsOf(Wrong)).toEqual([
      {
        code: "storage.driver-invalid",
        message: `${Wrong.name}'s driver is no database driver — @DatabaseStorage({ driver }) takes what a database driver's factory returns`,
        nodes: [APP],
      },
    ]);
    expect(codes(violationsOf(Raw))).toEqual(["storage.driver-invalid"]);
    expect(
      violationsOf({ database: database(), cluster: cluster(driverFor(StorageRole.Objects)) }).map(
        (one) => one.message,
      ),
    ).toContain(
      "MainCluster's driver is no cluster driver — @ClusterStorage({ driver }) takes what a cluster driver's factory returns",
    );
    expect(
      violationsOf({ database: database(), objects: objects(driverFor(StorageRole.Database)) }).map(
        (one) => one.message,
      ),
    ).toContain(
      "MainObjects's driver is no objects driver — @ObjectStorage({ driver }) takes what a objects driver's factory returns",
    );
  });

  it("a cluster needs a database that keeps durable lease rows, and names both", () => {
    expect(violationsOf({ database: database(), cluster: cluster() })).toEqual([
      {
        code: "storage.cluster-needs-durable-lease-store",
        message:
          "MainCluster is the cluster, but MainDatabase's driver keeps no durable lease rows (stub-backend): a cluster's leases keep their execution ids and cancel marks in the database — use a database driver that does (SqliteDriver, PostgresDriver, MongoDriver)",
        nodes: [APP],
      },
    ]);
  });

  it("a cluster beside a database whose driver is invalid names the driver only", () => {
    expect(
      codes(violationsOf({ database: database({}, {} as never), cluster: cluster() })),
    ).toEqual(["storage.driver-invalid"]);
  });

  it("a cluster beside a database that is none is for the slot rules to name", () => {
    expect(codes(violationsOf({ cluster: cluster() }))).toEqual(["storage.database-required"]);
  });
});

describe("#1356: the ttls", () => {
  const ttlsOf = (more: Record<string, unknown>) =>
    violationsOf(database(more)).map((one) => one.message);

  it("a duration in range or a Ttl it takes passes", () => {
    expect(ttlsOf({ auditLogTtl: Ttl.Forever, ledgerEntriesTtl: Ttl.Forever })).toEqual([]);
    expect(ttlsOf({ auditLogTtl: Ttl.None })).toEqual([]);
    expect(ttlsOf({ ledgerEntriesTtl: seconds(31) })).toEqual([]);
  });

  it("names the field and what is wrong with it", () => {
    expect(ttlsOf({ auditLogTtl: undefined, ledgerEntriesTtl: seconds(30) })).toEqual([
      "MainDatabase.auditLogTtl is required — a duration, or Ttl.Forever",
      "MainDatabase.ledgerEntriesTtl is 30000 ms, not above the lease's 30000 ms",
    ]);
    expect(ttlsOf({ auditLogTtl: "soon", ledgerEntriesTtl: Ttl.None })).toEqual([
      'MainDatabase.auditLogTtl is "soon", which this ttl does not take',
      `MainDatabase.ledgerEntriesTtl is "${Ttl.None}", which this ttl does not take`,
    ]);
    expect(ttlsOf({ auditLogTtl: 0 })).toEqual([
      "MainDatabase.auditLogTtl is 0, not a positive duration",
    ]);
    expect(violationsOf(database({ auditLogTtl: null })).map((one) => one.nodes)).toEqual([[APP]]);
  });

  it("ttlProblemOf: a positive finite duration up to a century, above the lease when its rows are fenced", () => {
    const century = hours(24 * 365 * 100);

    for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "5", null, {}])
      expect(ttlProblemOf(value, false)).toBe(`is ${shownValueOf(value)}, not a positive duration`);
    expect(ttlProblemOf(-0.5, false)).toBe("is -0.5, not a positive duration");
    expect(ttlProblemOf(1, false)).toBeUndefined();
    expect(ttlProblemOf(century, false)).toBeUndefined();
    expect(ttlProblemOf(century + 1, false)).toBe(
      `is ${String(century + 1)} ms, above a century (${String(century)} ms) — a cutoff a date cannot hold`,
    );
    expect(ttlProblemOf(30_000, true)).toBe("is 30000 ms, not above the lease's 30000 ms");
    expect(ttlProblemOf(29_999, true)).toBe("is 29999 ms, not above the lease's 30000 ms");
    expect(ttlProblemOf(30_001, true)).toBeUndefined();
    expect(ttlProblemOf(30_000, false)).toBeUndefined();
  });
});

describe("#1356: the keys", () => {
  const secretsOf = (more: Record<string, unknown>) =>
    secretViolations(APP, assembledStorageOf(database(more)) ?? {});

  it("no database, no secrets, no violation", () => {
    expect(secretViolations(APP, {})).toEqual([]);
    expect(secretsOf({})).toEqual([]);
  });

  it("a variable of two keys is named once for the later one, after the first that reads it", () => {
    expect(
      secretsOf({
        idempotencySecret: secret("KEY_ONE"),
        previousIdempotencySecret: secret.optional("KEY_TWO"),
        piiSecret: secret("KEY_ONE"),
        previousPiiSecret: secret.optional("KEY_TWO"),
      }),
    ).toEqual([
      {
        code: "storage.secret-shared",
        message:
          "the storage's piiSecret reads KEY_ONE, as its idempotencySecret does — give each key a variable of its own: rotating one would change every value made with the other",
        nodes: [APP],
      },
      {
        code: "storage.secret-shared",
        message:
          "the storage's previousPiiSecret reads KEY_TWO, as its previousIdempotencySecret does — give each key a variable of its own: rotating one would change every value made with the other",
        nodes: [APP],
      },
    ]);
    expect(
      secretsOf({ idempotencySecret: secret("KEY_ONE"), piiSecret: secret("KEY_TWO") }),
    ).toEqual([]);
  });

  it("is part of the storage's violations", () => {
    expect(
      codes(violationsOf(database({ idempotencySecret: secret("K"), piiSecret: secret("K") }))),
    ).toEqual(["storage.secret-shared"]);
  });
});

describe("#1356: a store listed beside the storage, and a retention beside a ttl", () => {
  const listedOf = (storage: unknown, providers: unknown[]) => violationsOf(storage, { providers });

  it("names a store class listed beside storage, with its contract", () => {
    expect(listedOf(database(), [SqliteCostLedgerRepository])).toEqual([
      {
        code: "storage.providers-conflict",
        message: `SqliteCostLedgerRepository (CostLedgerRepository) is listed in ${APP}'s providers beside its storage — the storage components provide the stores: remove it, and choose it in the component's driver`,
        nodes: [APP],
      },
    ]);
    expect(
      codes(listedOf(database(), [{ provide: Symbol("x"), useClass: SqliteCostLedgerRepository }])),
    ).toEqual(["storage.providers-conflict"]);
  });

  it("a class of no contract, a clock and a value provider are none", () => {
    expect(
      listedOf(database(), [StoreA, VirtualClock, { provide: Symbol("x"), useValue: 1 }]),
    ).toEqual([]);
  });

  it("the contracts that are no store are never a conflict", () => {
    for (const contract of [IdGenerator, Logger, FileRedactor, FileTranscriber])
      expect(listedOf(database(), [contract as never])).toEqual([]);
  });

  it("a file store is the objects' to name, only when the application declares them", () => {
    expect(listedOf(database(), [InMemoryFileRepository])).toEqual([]);
    expect(
      listedOf({ database: database(), objects: objects() }, [InMemoryFileRepository]).map(
        (one) => one.message,
      ),
    ).toEqual([
      `InMemoryFileRepository (FileRepository) is listed in ${APP}'s providers beside its storage — the storage components provide the stores: remove it, and choose it in the component's driver`,
    ]);
  });

  it("names a retention that a ttl of the storage replaces", () => {
    expect(
      violationsOf(database(), { retention: { auditLog: days(1), costLedgerEntries: 1 } }),
    ).toEqual([
      {
        code: "storage.retention-conflict",
        message:
          "@Application({ retention: { auditLog } }) is set beside storage: auditLogTtl of the @DatabaseStorage is where it is kept now",
        nodes: [APP],
      },
      {
        code: "storage.retention-conflict",
        message:
          "@Application({ retention: { costLedgerEntries } }) is set beside storage: ledgerEntriesTtl of the @DatabaseStorage is where it is kept now",
        nodes: [APP],
      },
    ]);
    for (const retention of [undefined, null, 5, {}, { other: 1 }])
      expect(violationsOf(database(), { retention })).toEqual([]);
  });
});

describe("#1356: what the storage components are read as", () => {
  it("declaredOf: a class is the database, an object names its slots, anything else none", () => {
    class Db {
      readonly isStub = true;
    }
    const none = { database: undefined, cluster: undefined, objects: undefined };

    expect(declaredOf(Db)).toStrictEqual({ database: Db, cluster: undefined, objects: undefined });
    expect(declaredOf({ database: Db, cluster: StoreA, objects: StoreB })).toStrictEqual({
      database: Db,
      cluster: StoreA,
      objects: StoreB,
    });
    for (const storage of [undefined, null, 5, "text"])
      expect(declaredOf(storage)).toStrictEqual(none);
  });

  it("assembledStorageOf: only the decorated components, each with what it recorded", () => {
    const Db = database();
    const Cl = cluster();
    const Ob = objects();

    expect(assembledStorageOf(undefined)).toBeUndefined();
    expect(assembledStorageOf({})).toStrictEqual({});
    expect(assembledStorageOf({ database: StoreA, cluster: 5 })).toStrictEqual({});
    expect(Object.keys(assembledStorageOf(Db) ?? {})).toEqual(["database"]);
    expect(Object.keys(assembledStorageOf({ cluster: Cl }) ?? {})).toEqual(["cluster"]);
    expect(Object.keys(assembledStorageOf({ objects: Ob }) ?? {})).toEqual(["objects"]);
  });

  it("assembledStorageOf keeps the class and the record of each component", () => {
    const Db = database();
    const Cl = cluster();
    const Ob = objects();
    const all = assembledStorageOf({ database: Db, cluster: Cl, objects: Ob });
    expect(all?.database?.cls).toBe(Db);
    expect(all?.cluster?.cls).toBe(Cl);
    expect(all?.objects?.cls).toBe(Ob);
    expect(all?.database?.meta.name).toBe("main-database");
  });

  it("classOf: a class, or the class a provider gives; a value is none", () => {
    expect(classOf(StoreA)).toBe(StoreA);
    expect(classOf({ provide: Symbol("x"), useClass: StoreB } as never)).toBe(StoreB);
    expect(classOf({ provide: Symbol("x"), useValue: 1 } as never)).toBeUndefined();
  });

  it("driverOf: the driver of the role asked, no other", () => {
    const driver = driverFor(StorageRole.Cluster);

    expect(driverOf({ driver }, StorageRole.Cluster)).toBe(driver);
    expect(driverOf({ driver }, StorageRole.Database)).toBeUndefined();
    expect(driverOf(undefined, StorageRole.Cluster)).toBeUndefined();
    expect(driverOf({ driver: {} }, StorageRole.Cluster)).toBeUndefined();
  });
});

describe("#1356: what the container is given", () => {
  const withDriver = (
    databaseExtra: Record<string, unknown>,
    clustered: boolean,
    objectsAlso = true,
  ) =>
    assembledStorageOf({
      database: database({}, driverFor(StorageRole.Database, databaseExtra)),
      ...(clustered
        ? { cluster: cluster(driverFor(StorageRole.Cluster, { providers: [StoreC] })) }
        : {}),
      ...(objectsAlso
        ? { objects: objects(driverFor(StorageRole.Objects, { providers: [StoreD] })) }
        : {}),
    }) ?? {};
  const stores = {
    providers: [StoreA, StoreB],
    coordinationStores: [StoreB],
    leaseStore: LeaseStore,
  };

  it("without a cluster: every store of the database, then the objects'", () => {
    const { providers, owned } = storageProvidersOf(withDriver(stores, false));

    expect(providers).toEqual([StoreA, StoreB, StoreD]);
    expect([...owned]).toEqual([StoreA, StoreB, StoreD]);
  });

  it("with a cluster: the database's stores but the ones it takes over, the cluster's, the objects', the lease store for the ids", () => {
    const { providers, owned } = storageProvidersOf(withDriver(stores, true));

    expect(providers).toEqual([
      StoreA,
      StoreC,
      StoreD,
      provide(EXECUTION_ID_STORE, LeaseStore as never),
    ]);
    expect([...owned]).toEqual([StoreA, StoreC, StoreD, LeaseStore]);
  });

  it("a database that names no coordination stores keeps all of its own; one with no lease store gives no ids", () => {
    const { providers } = storageProvidersOf(
      withDriver({ providers: [StoreA, StoreB] }, true, false),
    );

    expect(providers).toEqual([StoreA, StoreB, StoreC]);
  });

  it("a value provider has no class to own", () => {
    const value = provide(EXECUTION_ID_STORE, { isStub: true } as never);
    const { providers, owned } = storageProvidersOf(
      withDriver({ providers: [value, StoreA] }, false, false),
    );

    expect(providers).toEqual([value, StoreA]);
    expect([...owned]).toEqual([StoreA]);
  });

  it("a cluster with no database gives the cluster's stores alone", () => {
    const only = assembledStorageOf({
      cluster: cluster(driverFor(StorageRole.Cluster, { providers: [StoreC] })),
    });

    expect(storageProvidersOf(only ?? {}).providers).toEqual([StoreC]);
  });

  it("an empty storage gives nothing", () => {
    expect(storageProvidersOf({})).toEqual({ providers: [], owned: new Set() });
  });

  it("withStorageProviders lists them before the application's own and remembers the originals", () => {
    const own = { storage: undefined, providers: [StoreD] };
    expect(withStorageProviders(own)).toBe(own);
    expect(declaredOptionsOf(own)).toBe(own);
    expect(storageOwnedClassesOf(own)).toEqual(new Set());

    const options = {
      storage: {
        database: database({}, driverFor(StorageRole.Database, { providers: [StoreA] })),
      },
      providers: [StoreD],
    };
    const merged = withStorageProviders(options);

    expect(merged.providers).toEqual([StoreA, StoreD]);
    expect(declaredOptionsOf(merged)).toBe(options);
    expect([...storageOwnedClassesOf(merged)]).toEqual([StoreA]);
    expect(withStorageProviders({ storage: database(), providers: [] }).providers).toEqual([]);
  });
});

describe("#1356: the settings, the lines of describe and the retentions", () => {
  it("resolvedStorageOf reads every driver's references from the environment", () => {
    const storage =
      assembledStorageOf({
        database: database(
          {},
          driverFor(StorageRole.Database, { settings: { kind: "s", path: env("DB_PATH") } }),
        ),
        objects: objects(
          driverFor(StorageRole.Objects, { settings: { kind: "o", bucket: env("BUCKET") } }),
        ),
      }) ?? {};

    expect(resolvedStorageOf(undefined, {})).toEqual({});
    expect(resolvedStorageOf(storage, { DB_PATH: "/data/a.db", BUCKET: "files" })).toStrictEqual({
      database: { kind: "s", path: "/data/a.db" },
      cluster: undefined,
      objects: { kind: "o", bucket: "files" },
    });
    expect(() => resolvedStorageOf(storage, { BUCKET: "files" })).toThrow(
      /@DatabaseStorage driver/,
    );
    expect(() => resolvedStorageOf(storage, { DB_PATH: "x" })).toThrow(/@ObjectStorage driver/);
    const raw = assembledStorageOf({ database: database({}, {} as never) });
    expect(resolvedStorageOf(raw, {})).toStrictEqual({
      database: undefined,
      cluster: undefined,
      objects: undefined,
    });
    expect(resolvedStorageOf({}, {})).toStrictEqual({
      database: undefined,
      cluster: undefined,
      objects: undefined,
    });
  });

  it("storageLinesOf: one line for each component with a driver of its role, in role order", () => {
    const storage = assembledStorageOf({
      database: database(),
      cluster: cluster(driverFor(StorageRole.Cluster, { backend: "redis", describes: "a redis" })),
      objects: objects(driverFor(StorageRole.Objects, { backend: "s3", describes: "a bucket" })),
    });
    const wrong = assembledStorageOf({ objects: objects(driverFor(StorageRole.Database)) });

    expect(storageLinesOf(wrong)).toEqual([]);
    expect(storageLinesOf(undefined)).toEqual([]);
    expect(storageLinesOf({})).toEqual([]);
    expect(storageLinesOf(storage)).toEqual([
      { role: "database", name: "main-database", backend: "stub-backend", describes: "a stub" },
      { role: "cluster", name: "main-cluster", backend: "redis", describes: "a redis" },
      { role: "objects", name: "main-objects", backend: "s3", describes: "a bucket" },
    ]);
  });

  it("storageRetentionsOf: Forever is never removed, None is the next sweep, a duration is itself", () => {
    const retentions = (auditLogTtl: unknown, ledgerEntriesTtl: unknown) =>
      storageRetentionsOf(assembledStorageOf(database({ auditLogTtl, ledgerEntriesTtl })));

    expect(storageRetentionsOf(undefined)).toBeUndefined();
    expect(storageRetentionsOf({})).toBeUndefined();
    expect(retentions(Ttl.Forever, Ttl.Forever)).toStrictEqual({
      auditLogRetention: undefined,
      ledgerEntryRetention: undefined,
    });
    expect(retentions(Ttl.None, days(3))).toStrictEqual({
      auditLogRetention: 0,
      ledgerEntryRetention: days(3),
    });
    expect(retentions(days(2), Ttl.Forever)).toStrictEqual({
      auditLogRetention: days(2),
      ledgerEntryRetention: undefined,
    });
  });
});
