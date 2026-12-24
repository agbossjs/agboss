/**
 * #1624 AC5: a driver that inspects its schema is read before it is migrated: `stop-required` steps are refused
 * under `onlineOnly`, a schema too new or one it cannot migrate is refused before any step, live leases and
 * instances refuse a stop-required step unless `allowLiveLeases`, an online-safe step and a new database go
 * through whatever is live, and `dryRun` applies nothing. SQLite reports its file without creating it.
 */
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DatabaseStorage } from "../../src/index.js";
import { env } from "../../src/environments/index.js";
import { assembledStorageOf } from "../../src/storage/storage-assembly.js";
import {
  inspectedDatabaseOf,
  migratedDatabaseOf,
  refusalOfMigration,
} from "../../src/storage/storage-migrate.js";
import {
  defineStorageDriver,
  MigrationSafety,
  StorageRole,
  type SchemaRolloutState,
  type StorageSchemaReport,
} from "../../src/stores/index.js";
import { SqliteDriver } from "../../src/storage/drivers.js";
import { days } from "../../src/units/index.js";
import {
  SQLITE_SCHEMA_VERSION,
  MIGRATED_FROM,
} from "../../src/infrastructure/sqlite/sqlite-schema-version.js";

const step = (name: string, safety: MigrationSafety) => ({
  version: 2,
  name,
  safety,
  minReaderVersion: safety === MigrationSafety.StopRequired ? 2 : 1,
});

/** A report with what a test names; the rest is a database at version 1 of 2. */
const reportOf = (over: Partial<StorageSchemaReport> & { rollout: SchemaRolloutState }) => ({
  backend: "fake-sql",
  target: "fake-sql (schema public)",
  appliedVersion: 1,
  expectedVersion: 2,
  applied: [],
  pending: [step("0002_add_column", MigrationSafety.OnlineSafe)],
  liveLeases: 0,
  liveInstances: 0,
  ...over,
});

const migrate = vi.fn((_settings: unknown, _options: unknown) =>
  Promise.resolve({ applied: ["0002_add_column"] }),
);
let current: StorageSchemaReport = reportOf({ rollout: "online-safe" });
const inspectSchema = vi.fn((_settings: unknown) => Promise.resolve(current));

const driver = defineStorageDriver({
  role: StorageRole.Database,
  backend: "fake-sql",
  describes: "fake",
  settings: { kind: "fake-sql", url: env("FAKE_URL") },
  providers: [],
  migrate,
  inspectSchema,
});

@DatabaseStorage({ driver, auditLogTtl: days(1), ledgerEntriesTtl: days(1) })
class FakeDatabaseStorage {}

const storage = assembledStorageOf(FakeDatabaseStorage);
const processEnv = { FAKE_URL: "fake://db" };
const run = (options: Parameters<typeof migratedDatabaseOf>[2]) =>
  migratedDatabaseOf(storage, processEnv, options);

describe("AC5: the report gates the migration", () => {
  it("AC5: an online-safe step is applied online, whatever is live", async () => {
    migrate.mockClear();
    current = reportOf({ rollout: "online-safe", liveLeases: 4, liveInstances: 2 });

    const done = await run({ allowLiveLeases: false, onlineOnly: true });

    expect(done).toMatchObject({
      backend: "fake-sql",
      applied: ["0002_add_column"],
      dryRun: false,
    });
    expect(done?.report?.rollout).toBe("online-safe");
    expect(migrate).toHaveBeenCalledTimes(1);
  });

  it("AC5: a stop-required step under onlineOnly is store.stop-required, and nothing is applied", async () => {
    migrate.mockClear();
    current = reportOf({
      rollout: "stop-required",
      pending: [step("0002_drop_old", MigrationSafety.StopRequired)],
    });

    const refused = await run({ allowLiveLeases: false, onlineOnly: true }).catch(
      (e: unknown) => e,
    );

    expect(refused).toMatchObject({
      code: "store.migration-refused",
      details: { reason: "stop-required" },
    });
    expect((refused as Error).message).toContain("0002_drop_old");
    expect(migrate).not.toHaveBeenCalled();
  });

  it("AC5: a stop-required step with live leases is store.live-leases, with live instances store.live-instances; allowLiveLeases passes", async () => {
    migrate.mockClear();
    current = reportOf({ rollout: "stop-required", liveLeases: 3 });
    expect(await run({ allowLiveLeases: false }).catch((e: unknown) => e)).toMatchObject({
      code: "store.live-leases",
    });
    current = reportOf({ rollout: "stop-required", liveInstances: 2 });
    expect(await run({ allowLiveLeases: false }).catch((e: unknown) => e)).toMatchObject({
      code: "store.migration-refused",
      details: { reason: "live-instances" },
    });
    expect(migrate).not.toHaveBeenCalled();

    await run({ allowLiveLeases: true });

    expect(migrate).toHaveBeenCalledTimes(1);
  });

  it("AC5: a stop-required step with nothing live goes through without onlineOnly", async () => {
    migrate.mockClear();
    current = reportOf({ rollout: "stop-required" });

    await run({ allowLiveLeases: false });

    expect(migrate).toHaveBeenCalledTimes(1);
  });

  it("AC5: a new database (uninitialized) is migrated under onlineOnly: nobody reads an old schema", async () => {
    migrate.mockClear();
    current = reportOf({ rollout: "uninitialized", appliedVersion: 0, liveLeases: 9 });

    await run({ allowLiveLeases: false, onlineOnly: true });

    expect(migrate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["too-new", { code: "store.schema-too-new" }],
    [
      "incompatible",
      { code: "store.migration-refused", details: { reason: "schema-incompatible" } },
    ],
    [
      "incomplete",
      { code: "store.migration-refused", details: { reason: "migration-incomplete" } },
    ],
  ] as const)("AC5: a %s schema is refused as %j, before any step", async (rollout, expected) => {
    migrate.mockClear();
    current = reportOf({ rollout });

    const refused = await run({ allowLiveLeases: true }).catch((e: unknown) => e);

    expect(refused).toMatchObject(expected);
    expect(refused).toBeInstanceOf(Error);
    expect(migrate).not.toHaveBeenCalled();
  });

  it("AC5: a dry run applies nothing and says what it would apply", async () => {
    migrate.mockClear();
    current = reportOf({ rollout: "online-safe" });

    const done = await run({ allowLiveLeases: false, dryRun: true });

    expect(done).toMatchObject({ applied: ["0002_add_column"], dryRun: true });
    expect(migrate).not.toHaveBeenCalled();
  });

  it("AC5: a dry run is refused as the real run would be", async () => {
    current = reportOf({ rollout: "stop-required" });

    const refused = await run({ allowLiveLeases: false, onlineOnly: true, dryRun: true }).catch(
      (e: unknown) => e,
    );

    expect(refused).toMatchObject({
      code: "store.migration-refused",
      details: { reason: "stop-required" },
    });
  });

  it("AC5: inspectedDatabaseOf reads the report with the resolved settings and changes nothing", async () => {
    migrate.mockClear();
    inspectSchema.mockClear();
    current = reportOf({ rollout: "current", pending: [], appliedVersion: 2 });

    expect(await inspectedDatabaseOf(storage, processEnv)).toBe(current);
    expect(inspectSchema).toHaveBeenCalledExactlyOnceWith({ kind: "fake-sql", url: "fake://db" });
    expect(migrate).not.toHaveBeenCalled();
    expect(await inspectedDatabaseOf(undefined, {})).toBeUndefined();
  });

  it("ADR-0044: a stop-required step that names an older reader is a driver's mistake, refused before any step", async () => {
    migrate.mockClear();
    const wrong = { ...step("0002_drop_old", MigrationSafety.StopRequired), minReaderVersion: 1 };
    const message =
      "the fake-sql storage driver's step 0002_drop_old is stop-required at version 2 and lets a reader of version 1 open the database: its minReaderVersion must be its own version";
    for (const steps of [{ pending: [wrong] }, { pending: [], applied: [wrong] }]) {
      current = reportOf({ rollout: "stop-required", ...steps });
      await expect(run({ allowLiveLeases: true })).rejects.toThrow(message);
      await expect(inspectedDatabaseOf(storage, processEnv)).rejects.toThrow(message);
    }
    expect(migrate).not.toHaveBeenCalled();
  });

  it("AC5: refusalOfMigration is none for a current database", () => {
    expect(
      refusalOfMigration(reportOf({ rollout: "current", pending: [] }), { allowLiveLeases: false }),
    ).toBeUndefined();
  });
});

describe("AC5: SQLite reports its file without creating it", () => {
  const folder = mkdtempSync(join(tmpdir(), "agboss-schema-"));
  const storageAt = (path: string) => {
    @DatabaseStorage({
      driver: SqliteDriver({ path }),
      auditLogTtl: days(1),
      ledgerEntriesTtl: days(1),
    })
    class Storage {}
    return assembledStorageOf(Storage);
  };
  const reportAt = (path: string) => inspectedDatabaseOf(storageAt(path), {});
  const stamped = (path: string, version: number) => {
    const database = new DatabaseSync(path);
    database.exec(
      "CREATE TABLE agboss_schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
    );
    database.prepare("INSERT INTO agboss_schema (id, version) VALUES (1, ?)").run(version);
    database.close();
  };

  it("AC5: a missing file is uninitialized and stays missing", async () => {
    const path = join(folder, "missing.sqlite");

    expect(await reportAt(path)).toMatchObject({
      backend: "sqlite",
      rollout: "uninitialized",
      appliedVersion: 0,
      expectedVersion: SQLITE_SCHEMA_VERSION,
    });
    expect(existsSync(path)).toBe(false);
  });

  it("AC5: a newer stamp is too-new, the 0.1.2 baseline stop-required, an older one incompatible", async () => {
    const cases: [number, SchemaRolloutState][] = [
      [SQLITE_SCHEMA_VERSION + 1, "too-new"],
      [MIGRATED_FROM, "stop-required"],
      [50, "incompatible"],
    ];
    for (const [version, rollout] of cases) {
      const path = join(folder, `v${String(version)}.sqlite`);
      stamped(path, version);

      const report = await reportAt(path);

      expect(report?.rollout, String(version)).toBe(rollout);
      expect(report?.appliedVersion).toBe(version);
      expect(report?.target).toBe(`sqlite (${path})`);
    }
    const path = join(folder, `v${String(MIGRATED_FROM)}.sqlite`);
    expect((await reportAt(path))?.pending[0]?.safety).toBe(MigrationSafety.StopRequired);
  });

  it("AC5: this build's stamp with its tables missing, as an interrupted migration leaves it, is not current: the rest is online-safe, and current once it is done", async () => {
    const path = join(folder, "interrupted.sqlite");
    stamped(path, SQLITE_SCHEMA_VERSION);

    expect(await reportAt(path)).toMatchObject({
      rollout: "online-safe",
      appliedVersion: SQLITE_SCHEMA_VERSION,
      pending: [{ name: "finish-interrupted-migration", safety: MigrationSafety.OnlineSafe }],
    });

    await migratedDatabaseOf(storageAt(path), {}, { allowLiveLeases: false });

    expect(await reportAt(path)).toMatchObject({
      rollout: "current",
      appliedVersion: SQLITE_SCHEMA_VERSION,
      pending: [],
    });
  });

  it("AC5: the cleanup", () => {
    rmSync(folder, { recursive: true, force: true });
    expect(existsSync(folder)).toBe(false);
  });
});
