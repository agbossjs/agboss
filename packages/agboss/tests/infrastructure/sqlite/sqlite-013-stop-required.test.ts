/**
 * #1617, ADR-0044: from 0.1.3 to this release a SQLite file is stopped, migrated, started. A live lease refuses the first open, with
 * the file as it was; one that ran out (its process was killed) does not. A start waits for the live ones to run out, and a lease
 * taken or renewed meanwhile refuses it at once. `agboss db migrate` is the same step by hand; `--online-only` refuses it, `--allow-live-leases` goes on.
 * A file of a build that reads what this one stamps is not asked.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { builtApplicationOf } from "../../../src/application/create-app.js";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { Application, DatabaseStorage } from "../../../src/index.js";
import { StoreClock, StoreTimeSource } from "../../../src/infrastructure/clock.js";
import {
  openSqliteDatabase,
  SqliteConnection,
} from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import { sqliteLeasesLapsed } from "../../../src/infrastructure/sqlite/sqlite-lease-wait.js";
import {
  isLapsing,
  liveLeasesOf,
  liveLeasesRefusal,
} from "../../../src/infrastructure/sqlite/sqlite-old-leases.js";
import {
  isStopRequired,
  MIGRATED_FROM,
  SQLITE_MIN_READER_VERSION,
  SQLITE_SCHEMA_VERSION,
  stampOf,
} from "../../../src/infrastructure/sqlite/sqlite-schema-version.js";
import { CLUSTER_LEASE_EXPIRY } from "../../../src/infrastructure/cluster-lease-types.js";
import { SqliteDriver } from "../../../src/storage/drivers.js";
import { assembledStorageOf } from "../../../src/storage/storage-assembly.js";
import { migratedDatabaseOf } from "../../../src/storage/storage-migrate.js";
import { migratedSqlite } from "../../../src/storage/sqlite-migrate.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { NoteWorkflow } from "./fixtures/sqlite.workflow.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const memoryExists = vi.hoisted(() => ({ present: false, checked: false }));

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    existsSync: (...args: Parameters<typeof original.existsSync>) => {
      if (memoryExists.present && args[0] === ":memory:") {
        memoryExists.checked = true;
        return true;
      }
      return original.existsSync(...args);
    },
  };
});

/** The stamp of the released 0.1.3. */
const RELEASED_013 = 108;
/** The last stamp under which a build ignores the trees' ends (#1689). */
const BEFORE_ENDS = 110;

/** The lease of the old process: when it ends, and whether its holder released it. */
interface OldLease {
  readonly endsAt: number;
  readonly released?: 0 | 1;
}

/** Far past any test's run: a lease live on the host's clock. */
const HELD: OldLease = { endsAt: Date.UTC(2100, 0, 1) };
/** Its process was killed long ago: never released, run out. */
const KILLED: OldLease = { endsAt: 1 };
const RELEASED: OldLease = { ...HELD, released: 1 };

/** A file stamped `stamp` without the root queue, with one lease of the old process. */
function fileOf(stamp: number, { endsAt, released = 0 }: OldLease): string {
  const path = temporarySqlitePath();
  connectionTo(path).onDestroy();
  const old = openSqliteDatabase(path);
  old.exec("DROP TABLE root_execution_queue");
  old
    .prepare(
      `INSERT INTO execution_leases (tenant_id, root_execution_id, holder_instance_id, lease_epoch, expires_at, released)
       VALUES ('default', 'root-1', 'pod-old', 1, ?, ?)`,
    )
    .run(endsAt, released);
  old.prepare("UPDATE agboss_schema SET version = ? WHERE id = 1").run(stamp);
  old.close();
  return path;
}

/** The stamp of the file, and whether it has the root queue. */
function stateOf(path: string): { readonly stamp: number; readonly hasQueue: boolean } {
  const database = openSqliteDatabase(path);
  try {
    const queue = database
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE name = 'root_execution_queue'")
      .get();
    return { stamp: stampOf(database), hasQueue: queue !== undefined };
  } finally {
    database.close();
  }
}

function storageOver(path: string) {
  @DatabaseStorage({
    driver: SqliteDriver({ path }),
    auditLogTtl: days(1),
    ledgerEntriesTtl: days(1),
  })
  class FileStorage {}
  return FileStorage;
}

const migrate = (
  path: string,
  options: {
    readonly allowLiveLeases?: boolean;
    readonly onlineOnly?: boolean;
    readonly dryRun?: boolean;
  } = {},
) => {
  return migratedDatabaseOf(
    assembledStorageOf(storageOver(path)),
    {},
    { allowLiveLeases: false, ...options },
  );
};

/** `count` seconds, one after the other: a jump would wake a loop of waits once. */
async function pass(clock: VirtualClock, count: number): Promise<void> {
  for (let done = 0; done < count; done += 1) await clock.advance(seconds(1));
}

/** The stores' clock, standing at `now`. */
const storeClockAt = (now: number): StoreClock =>
  new StoreClock(StoreTimeSource.Test, { now: () => new Date(now) });

/** An application whose database is the file at `path`. */
function applicationOver(path: string) {
  @Application({
    name: "stop-required-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [NoteWorkflow],
    budgets: TEST_BUDGETS,
    storage: storageOver(path),
  })
  class FileApplication {}
  return FileApplication;
}

const UNTOUCHED = { stamp: RELEASED_013, hasQueue: false };
const MIGRATED = { stamp: SQLITE_SCHEMA_VERSION, hasQueue: true };

describe("the first open of a 0.1.3 file", () => {
  it.each([
    ["0.1.3", RELEASED_013],
    ["a build before the trees' ends (#1689)", BEFORE_ENDS],
  ])(
    "is refused while a process of %s holds a lease, the file as it was, and says what to do",
    (_, stamp) => {
      const path = fileOf(stamp, HELD);

      expect(() => connectionTo(path)).toThrow(StoreError.LiveLeases);
      expect(() => connectionTo(path)).toThrow("holds 1 live execution lease: ");
      expect(stateOf(path)).toEqual({ stamp, hasQueue: false });
    },
  );

  it.each([
    ["was released", RELEASED],
    ["ran out: its process was killed", KILLED],
  ])("migrates it when the lease %s", (_, lease) => {
    const path = fileOf(RELEASED_013, lease);

    connectionTo(path).onDestroy();

    expect(stateOf(path)).toEqual(MIGRATED);
  });

  it.each([
    ["ends soon", 30_000, "the last one ends at 1970-01-01T00:00:30.000Z; stop every instance"],
    [
      "ends later than a lease lasts",
      35_001,
      "the last one ends at 1970-01-01T00:00:35.001Z, later than a lease lasts: the clock of this host was probably set back; stop every instance",
    ],
    [
      "mirrors a cluster's lease",
      CLUSTER_LEASE_EXPIRY.getTime(),
      "one mirrors a lease of the application's @ClusterStorage and has no end here, so the file cannot say whether its process still runs; stop every instance",
    ],
  ])("says what it knows of a lease that %s, and the way out", (_, endsAt, told) => {
    const path = fileOf(RELEASED_013, { endsAt });
    const open = () => new SqliteConnection({ kind: "sqlite", path }, storeClockAt(0));

    expect(open).toThrow(told);
    expect(open).toThrow(
      "if you made sure that none runs any more, run agboss db migrate --allow-live-leases once",
    );
    expect(stateOf(path)).toEqual(UNTOUCHED);
  });

  it("uses plural 'leases' when more than one is live, subtracts now in isLapsing, and returns zeros with no lease table", () => {
    const empty = new DatabaseSync(":memory:");
    expect(liveLeasesOf(empty, new Date(10_000))).toEqual({
      count: 0,
      until: 0,
      newest: 0,
      epochs: 0,
    });
    empty.close();

    const live = { count: 2, until: 40_000, newest: 40_000, epochs: 2 };
    expect(isLapsing(live, new Date(10_000))).toBe(true);
    expect(liveLeasesRefusal(live, new Date(10_000)).message).toContain(
      "holds 2 live execution leases: ",
    );
    expect(isStopRequired(MIGRATED_FROM)).toBe(true);
    expect(isStopRequired(MIGRATED_FROM - 1)).toBe(false);
  });

  it("reads the lease by the stores' clock: live until its end, not at it", () => {
    const path = fileOf(RELEASED_013, { endsAt: 5_000 });
    const openAt = (now: number) =>
      new SqliteConnection({ kind: "sqlite", path }, storeClockAt(now));

    expect(() => openAt(4_999)).toThrow(StoreError.LiveLeases);
    openAt(5_000).onDestroy();

    expect(stateOf(path)).toEqual(MIGRATED);
  });

  it("asks no lease of a file whose build reads what this one stamps, nor of a current one", () => {
    for (const stamp of [SQLITE_MIN_READER_VERSION, SQLITE_SCHEMA_VERSION]) {
      const path = fileOf(stamp, HELD);
      connectionTo(path).onDestroy();
      expect(stateOf(path)).toEqual(MIGRATED);
    }
  });
});

describe("a start over a 0.1.3 file waits for the old leases to lapse", () => {
  /** The wait on a virtual clock that starts at 0; `isOver` tells whether it ended. */
  function startOn(
    path: string,
    settings: { readonly isTemporary?: boolean; readonly isReadOnly?: boolean } = {},
  ) {
    const clock = new VirtualClock(new Date(0));
    const state = { isOver: false };
    const wait = sqliteLeasesLapsed(
      { kind: "sqlite", path, ...settings },
      { clock, storeClock: new StoreClock(StoreTimeSource.Test, clock) },
    ).then(() => {
      state.isOver = true;
    });
    return { clock, state, wait };
  }
  /** What a process does to the file while the start waits. */
  const changed = (path: string, statement: string): void => {
    const database = openSqliteDatabase(path);
    database.exec(statement);
    database.close();
  };
  const warnings = () => vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("goes on as soon as the lease of a killed process has run out, and says that it waits", async () => {
    const warned = warnings();
    const path = fileOf(RELEASED_013, { endsAt: 30_000 });
    const clock = new VirtualClock(new Date(10_000));
    const closeSpy = vi.spyOn(DatabaseSync.prototype, "close");
    let isOver = false;
    const wait = sqliteLeasesLapsed(
      { kind: "sqlite", path },
      { clock, storeClock: new StoreClock(StoreTimeSource.Test, clock) },
    ).then(() => {
      isOver = true;
    });

    await pass(clock, 19);
    expect(isOver).toBe(false);
    await pass(clock, 1);
    await wait;

    expect(warned).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("waits about 20 s"), {
      code: "AGBOSS_SQLITE_LEASE_WAIT",
    });
    expect(closeSpy).toHaveBeenCalled();
    expect(stateOf(path)).toEqual(UNTOUCHED);
  });

  it("returns at once for a non-string path even when it points to an existing file", async () => {
    const warned = warnings();
    const path = fileOf(RELEASED_013, { endsAt: 30_000 });
    const clock = new VirtualClock(new Date(0));
    await expect(
      sqliteLeasesLapsed(
        { kind: "sqlite", path: pathToFileURL(path) },
        { clock, storeClock: storeClockAt(0) },
      ),
    ).resolves.toBeUndefined();
    expect(warned).not.toHaveBeenCalled();
  });

  it.each<[string, (path: string) => void]>([
    [
      "renewed",
      (path) => {
        changed(path, "UPDATE execution_leases SET expires_at = 31000");
      },
    ],
    [
      "taken again, and released before the next look",
      (path) => {
        changed(path, "UPDATE execution_leases SET lease_epoch = 2, released = 1");
      },
    ],
    [
      "taken by another execution",
      (path) => {
        changed(
          path,
          `INSERT INTO execution_leases (tenant_id, root_execution_id, holder_instance_id, lease_epoch, expires_at, released)
           VALUES ('default', 'root-2', 'pod-old', 1, 31000, 0)`,
        );
      },
    ],
  ])("is refused at once when a lease was %s: a process still runs", async (_, change) => {
    warnings();
    const path = fileOf(RELEASED_013, { endsAt: 30_000 });
    const { clock, wait } = startOn(path);
    const refused = expect(wait).rejects.toMatchObject({
      code: "store.live-leases",
      message: expect.stringContaining("an instance of that version still runs") as string,
    });

    await pass(clock, 1);
    change(path);
    await pass(clock, 1);
    await refused;

    expect(stateOf(path)).toEqual(UNTOUCHED);
  });

  it("takes a plain release for a stop, not for a running process", async () => {
    warnings();
    const path = fileOf(RELEASED_013, { endsAt: 30_000 });
    const { clock, wait } = startOn(path);

    await pass(clock, 1);
    changed(path, "UPDATE execution_leases SET released = 1");
    await pass(clock, 1);

    await expect(wait).resolves.toBeUndefined();
    expect(clock.now().getTime()).toBe(2_000);
  });

  it("goes on when another instance of this build migrated the file meanwhile", async () => {
    warnings();
    const path = fileOf(RELEASED_013, { endsAt: 30_000 });
    const { clock, wait } = startOn(path);

    await pass(clock, 1);
    changed(path, `UPDATE agboss_schema SET version = ${String(SQLITE_SCHEMA_VERSION)}`);
    changed(path, "UPDATE execution_leases SET expires_at = 60000");
    await pass(clock, 1);

    await expect(wait).resolves.toBeUndefined();
    expect(clock.now().getTime()).toBe(2_000);
  });

  it("does not take the lease of an instance of this build for an old one, when it migrates the file during a look", async () => {
    warnings();
    const path = fileOf(RELEASED_013, { endsAt: 30_000 });
    const clock = new VirtualClock(new Date(0));
    let reads = 0;
    const storeClock = new StoreClock(StoreTimeSource.Test, {
      now: () => {
        reads += 1;
        // the second read is the first look's: the other instance migrates and takes a lease right then
        if (reads === 2) {
          changed(path, `UPDATE agboss_schema SET version = ${String(SQLITE_SCHEMA_VERSION)}`);
          changed(path, "UPDATE execution_leases SET lease_epoch = 2, expires_at = 31000");
        }
        return clock.now();
      },
    });
    const wait = sqliteLeasesLapsed({ kind: "sqlite", path }, { clock, storeClock });
    const passed = expect(wait).resolves.toBeUndefined();

    await pass(clock, 1);
    await passed;
  });

  it("looks for a minute at most, whatever the clock of the stores says", async () => {
    warnings();
    const path = fileOf(RELEASED_013, { endsAt: 30_000 });
    const clock = new VirtualClock(new Date(0));
    let isOver = false;
    const wait = sqliteLeasesLapsed(
      { kind: "sqlite", path },
      { clock, storeClock: storeClockAt(0) },
    ).then(() => {
      isOver = true;
    });

    await pass(clock, 59);
    expect(isOver).toBe(false);
    await pass(clock, 1);
    await wait;
  });

  it("waits for a lease with up to its duration and five seconds left, not for a longer one", async () => {
    const warned = warnings();
    await startOn(fileOf(RELEASED_013, { endsAt: 35_001 })).wait;
    expect(warned).not.toHaveBeenCalled();

    const { clock, wait } = startOn(fileOf(RELEASED_013, { endsAt: 35_000 }));
    await pass(clock, 35);
    await wait;
    expect(warned).toHaveBeenCalledOnce();
  });

  it("does not wait for a released lease, one that ran out, a file this build shares, one with a mirrored lease, a temporary, missing or in-memory one", async () => {
    const warned = warnings();
    const missing = join(dirname(temporarySqlitePath()), "missing.sqlite");

    for (const path of [
      fileOf(RELEASED_013, RELEASED),
      fileOf(RELEASED_013, { endsAt: 0 }),
      fileOf(SQLITE_MIN_READER_VERSION, { endsAt: 20_000 }),
      fileOf(RELEASED_013, { endsAt: CLUSTER_LEASE_EXPIRY.getTime() }),
      missing,
      ":memory:",
    ])
      await startOn(path).wait;
    await startOn(fileOf(RELEASED_013, { endsAt: 20_000 }), { isTemporary: true }).wait;

    expect(warned).not.toHaveBeenCalled();
    expect(existsSync(missing)).toBe(false);
  });

  it("a process that only reads takes no write lock on a file with old leases and changes nothing in it (#1849)", async () => {
    const warned = warnings();
    const path = fileOf(RELEASED_013, { endsAt: 20_000 });
    // a write connection would switch the file to a write-ahead log, which needs the lock too
    changed(path, "PRAGMA journal_mode = DELETE");
    const before = readFileSync(path);
    const older = new DatabaseSync(path);
    // the old process holds the write lock from here to the end
    older.exec("BEGIN IMMEDIATE");

    const { state, wait } = startOn(path, { isReadOnly: true });
    await wait;

    expect(state.isOver).toBe(true);
    expect(() => new SqliteConnection({ kind: "sqlite", path, isReadOnly: true })).toThrow(
      StoreError.SchemaMissing,
    );
    expect(warned).not.toHaveBeenCalled();
    expect(readFileSync(path)).toEqual(before);
    expect(readdirSync(dirname(path)).filter((name) => /-(wal|shm|journal)$/u.test(name))).toEqual(
      [],
    );
    older.exec("COMMIT");
    older.close();
    expect(readFileSync(path)).toEqual(before);
  });

  it("an application starts so: it waits, then migrates the file", async () => {
    const warned = warnings();
    const path = fileOf(RELEASED_013, { endsAt: 20_000 });
    const clock = new VirtualClock(new Date(0));
    const starting = builtApplicationOf(
      applicationOver(path),
      { handleSignals: false },
      {
        registersBuild: true,
        clock,
        storeClock: new StoreClock(StoreTimeSource.Test, clock),
        quiet: true,
      },
    );

    // the assembly comes before the wait: advance only once the start sleeps
    await vi.waitFor(() => {
      expect(warned).toHaveBeenCalled();
    });
    expect(stateOf(path)).toEqual(UNTOUCHED);
    await pass(clock, 20);
    const { app } = await starting;

    expect(stateOf(path)).toEqual(MIGRATED);
    await app.close();
  });
});

describe("agboss db migrate on a SQLite file", () => {
  it("applies the steps of a 0.1.3 file with no lease held, and none the second time", async () => {
    const path = fileOf(RELEASED_013, RELEASED);

    const done = await migrate(path);

    expect(done).toMatchObject({ backend: "sqlite", dryRun: false });
    expect(done?.applied).toContain("root-execution-queue");
    expect(done?.applied).toEqual(done?.report?.pending.map((step) => step.name));
    expect(stateOf(path)).toEqual(MIGRATED);
    expect((await migrate(path))?.applied).toEqual([]);
  });

  it("needs no flag after a killed process: its lease ran out", async () => {
    const path = fileOf(RELEASED_013, KILLED);

    expect((await migrate(path))?.report?.liveLeases).toBe(0);
    expect(stateOf(path)).toEqual(MIGRATED);
  });

  it("refuses it under --online-only and while a lease is held; --allow-live-leases goes on", async () => {
    const path = fileOf(RELEASED_013, HELD);

    await expect(migrate(path, { onlineOnly: true })).rejects.toMatchObject({
      code: "store.migration-refused",
      details: { reason: "stop-required" },
    });
    await expect(migrate(path)).rejects.toThrow(StoreError.LiveLeases);
    expect(stateOf(path)).toEqual(UNTOUCHED);

    await migrate(path, { allowLiveLeases: true });
    expect(stateOf(path)).toEqual(MIGRATED);
  });

  it("changes nothing on a dry run, and makes no file that is not there", async () => {
    const path = fileOf(RELEASED_013, RELEASED);
    expect((await migrate(path, { dryRun: true }))?.applied).toContain("root-execution-queue");
    expect(stateOf(path)).toEqual(UNTOUCHED);

    const missing = join(dirname(path), "missing.sqlite");
    expect((await migrate(missing))?.applied).toEqual([]);
    expect(existsSync(missing)).toBe(false);
    expect((await migrate(":memory:"))?.applied).toEqual([]);
    expect(await migratedSqlite(pathToFileURL(path), { allowLiveLeases: false })).toEqual({
      applied: [],
    });
    expect(stateOf(path)).toEqual(UNTOUCHED);

    const closeSpy = vi.spyOn(DatabaseSync.prototype, "close");
    memoryExists.present = true;
    memoryExists.checked = false;
    try {
      expect(await migratedSqlite(":memory:", { allowLiveLeases: false })).toEqual({ applied: [] });
      expect(memoryExists.checked).toBe(false);
      expect(closeSpy).not.toHaveBeenCalled();
    } finally {
      memoryExists.present = false;
    }

    expect((await migratedSqlite(path, { allowLiveLeases: false })).applied).toContain(
      "root-execution-queue",
    );
    // inspectedSqliteSchema closes its connection and migratedSqlite closes its own
    expect(closeSpy).toHaveBeenCalledTimes(2);
    closeSpy.mockRestore();
  });

  it("skips migrateTurnDatabase when no turn migration is pending", async () => {
    const path = fileOf(RELEASED_013, RELEASED);
    await migrate(path);
    const db = openSqliteDatabase(path);
    // user_version = 0 means no Turn tables yet: hasPendingTurnMigration is false
    db.exec("PRAGMA user_version = 0");
    db.close();

    expect((await migratedSqlite(path, { allowLiveLeases: false })).applied).toEqual([]);
    const check = openSqliteDatabase(path);
    expect(check.prepare("PRAGMA user_version").get()).toEqual({ user_version: 0 });
    check.close();
  });
});
