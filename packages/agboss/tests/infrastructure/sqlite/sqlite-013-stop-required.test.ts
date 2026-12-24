/**
 * #1617, ADR-0044: from 0.1.3 to this release a SQLite file is stopped, migrated, started. A live lease refuses the first open, with
 * the file as it was; one that ran out (its process was killed) does not. A start waits for the live ones to lapse, so only a lease
 * that is renewed refuses it. `agboss db migrate` is the same step by hand; `--online-only` refuses it, `--allow-live-leases` goes on.
 * A file of a build that reads what this one stamps is not asked.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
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
  SQLITE_MIN_READER_VERSION,
  SQLITE_SCHEMA_VERSION,
  stampOf,
} from "../../../src/infrastructure/sqlite/sqlite-schema-version.js";
import { SqliteDriver } from "../../../src/storage/drivers.js";
import { assembledStorageOf } from "../../../src/storage/storage-assembly.js";
import { migratedDatabaseOf } from "../../../src/storage/storage-migrate.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { NoteWorkflow } from "./fixtures/sqlite.workflow.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

/** The stamp of the released 0.1.3. */
const RELEASED_013 = 108;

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
  it("is refused while an old process holds a lease, the file as it was, and says what to do", () => {
    const path = fileOf(RELEASED_013, HELD);

    expect(() => connectionTo(path)).toThrow(StoreError.LiveLeases);
    expect(() => connectionTo(path)).toThrow(
      "holds 1 live execution lease: an instance of that version still runs, stop every one of them and start again",
    );
    expect(stateOf(path)).toEqual(UNTOUCHED);
  });

  it.each([
    ["was released", RELEASED],
    ["ran out: its process was killed", KILLED],
  ])("migrates it when the lease %s", (_, lease) => {
    const path = fileOf(RELEASED_013, lease);

    connectionTo(path).onDestroy();

    expect(stateOf(path)).toEqual(MIGRATED);
  });

  it("reads the lease by the stores' clock: live until its end, not at it", () => {
    const path = fileOf(RELEASED_013, { endsAt: 5_000 });
    const openAt = (now: number) =>
      new SqliteConnection(
        { kind: "sqlite", path },
        new StoreClock(StoreTimeSource.Test, { now: () => new Date(now) }),
      );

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
  function startOn(path: string, settings: { readonly isTemporary?: boolean } = {}) {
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
  /** The old process at work: its lease now ends at `endsAt`. */
  const renew = (path: string, endsAt: number): void => {
    const database = openSqliteDatabase(path);
    database.prepare("UPDATE execution_leases SET expires_at = ?").run(endsAt);
    database.close();
  };
  const warnings = () => vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("goes on as soon as the lease of a killed process has run out, and says that it waits", async () => {
    const warned = warnings();
    const path = fileOf(RELEASED_013, { endsAt: 20_000 });
    const { clock, state, wait } = startOn(path);

    await pass(clock, 19);
    expect(state.isOver).toBe(false);
    await pass(clock, 1);
    await wait;

    expect(warned).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("waits up to 60 s"), {
      code: "AGBOSS_SQLITE_LEASE_WAIT",
    });
    expect(stateOf(path)).toEqual(UNTOUCHED);
  });

  it("ends after a minute when the lease keeps being renewed: the open then refuses", async () => {
    warnings();
    const path = fileOf(RELEASED_013, { endsAt: 30_000 });
    const { clock, state, wait } = startOn(path);

    for (let at = 10_000; at < 60_000; at += 10_000) {
      await pass(clock, 10);
      renew(path, at + 30_000);
    }
    await pass(clock, 9);
    expect(state.isOver).toBe(false);
    await pass(clock, 1);
    await wait;

    expect(
      () =>
        new SqliteConnection({ kind: "sqlite", path }, new StoreClock(StoreTimeSource.Test, clock)),
    ).toThrow(StoreError.LiveLeases);
    expect(stateOf(path)).toEqual(UNTOUCHED);
  });

  it.each([
    ["twice what a longer lease has left", 45_000, "90 s"],
    ["ten minutes at most", 3_600_000, "600 s"],
  ])("waits %s", async (_, endsAt, bound) => {
    const warned = warnings();
    const path = fileOf(RELEASED_013, { endsAt });
    const { clock, wait } = startOn(path);

    await pass(clock, 600);
    await wait;

    expect(warned).toHaveBeenCalledWith(
      expect.stringContaining(`up to ${bound}`),
      expect.anything(),
    );
  });

  it("does not wait for a released lease, one that ran out, a file this build shares, a temporary, missing or in-memory one", async () => {
    const warned = warnings();
    const missing = join(dirname(temporarySqlitePath()), "missing.sqlite");

    for (const path of [
      fileOf(RELEASED_013, RELEASED),
      fileOf(RELEASED_013, { endsAt: 0 }),
      fileOf(SQLITE_MIN_READER_VERSION, HELD),
      missing,
      ":memory:",
    ])
      await startOn(path).wait;
    await startOn(fileOf(RELEASED_013, HELD), { isTemporary: true }).wait;

    expect(warned).not.toHaveBeenCalled();
    expect(existsSync(missing)).toBe(false);
  });

  it("an application starts so: it waits, then migrates the file", async () => {
    warnings();
    const path = fileOf(RELEASED_013, { endsAt: 20_000 });
    const clock = new VirtualClock(new Date(0));
    const starting = builtApplicationOf(
      applicationOver(path),
      { handleSignals: false },
      { clock, storeClock: new StoreClock(StoreTimeSource.Test, clock), quiet: true },
    );

    // the assembly comes before the wait: advance only once the start sleeps
    await vi.waitFor(() => {
      expect(process.emitWarning).toHaveBeenCalled();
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
  });
});
