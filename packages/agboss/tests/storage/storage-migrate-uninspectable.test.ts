/**
 * Review 0.1.4 (pii-storage I-5, M-3): a driver that cannot inspect its schema is never trusted with `--online-only`
 * (it would apply a stop-required step with the previous build live), and a dry run of it never reads as "nothing pending".
 */
import { describe, expect, it, vi } from "vitest";
import { DatabaseStorage } from "../../src/index.js";
import { env } from "../../src/environments/index.js";
import { MigrationRefusal, MigrationRefusedError } from "../../src/storage/migration-refused.js";
import { assembledStorageOf } from "../../src/storage/storage-assembly.js";
import { migratedDatabaseOf, uninspectableDatabaseOf } from "../../src/storage/storage-migrate.js";
import { defineStorageDriver, StorageRole } from "../../src/stores/index.js";
import { days } from "../../src/units/index.js";

const migrate = vi.fn((_settings: unknown, _options: unknown) =>
  Promise.resolve({ applied: ["0002_contract"] }),
);

const driver = defineStorageDriver({
  role: StorageRole.Database,
  backend: "blind-sql",
  describes: "a driver with no inspectSchema",
  settings: { kind: "blind-sql", url: env("BLIND_URL") },
  providers: [],
  migrate,
});

@DatabaseStorage({ driver, auditLogTtl: days(1), ledgerEntriesTtl: days(1) })
class BlindStorage {}

const run = (options: { onlineOnly?: boolean; dryRun?: boolean }) =>
  migratedDatabaseOf(
    assembledStorageOf(BlindStorage),
    { BLIND_URL: "x" },
    { allowLiveLeases: false, ...options },
  );

describe("a database driver without inspectSchema", () => {
  it("refuses --online-only without calling migrate", async () => {
    migrate.mockClear();

    const error = await run({ onlineOnly: true }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MigrationRefusedError);
    expect((error as MigrationRefusedError).reason).toBe(MigrationRefusal.Uninspectable);
    expect(migrate).not.toHaveBeenCalled();
  });

  it("refuses --dry-run instead of reporting nothing pending", async () => {
    migrate.mockClear();

    const error = await run({ dryRun: true }).catch((caught: unknown) => caught);

    expect((error as MigrationRefusedError).reason).toBe(MigrationRefusal.Uninspectable);
    expect(migrate).not.toHaveBeenCalled();
  });

  it("still migrates a plain run", async () => {
    migrate.mockClear();

    expect(await run({})).toStrictEqual({
      backend: "blind-sql",
      applied: ["0002_contract"],
      dryRun: false,
    });
  });
});

describe("uninspectableDatabaseOf", () => {
  it("is the refusal of --online-only for a driver that migrates a schema it cannot inspect", () => {
    const refusal = uninspectableDatabaseOf(assembledStorageOf(BlindStorage));

    expect(refusal).toBeInstanceOf(MigrationRefusedError);
    expect(refusal?.reason).toBe(MigrationRefusal.Uninspectable);
    expect(refusal?.message).toContain("blind-sql");
    expect(refusal?.message).toContain("--online-only");
  });

  it("is none without a database, for a driver that migrates nothing and for one that inspects", () => {
    const base = {
      role: StorageRole.Database,
      describes: "a driver",
      settings: { kind: "other-sql", url: env("BLIND_URL") },
      providers: [],
    } as const;
    const still = defineStorageDriver({ ...base, backend: "still-sql" });
    const seeing = defineStorageDriver({
      ...base,
      backend: "seeing-sql",
      migrate,
      inspectSchema: () => Promise.reject(new Error("not asked")),
    });
    @DatabaseStorage({ driver: still, auditLogTtl: days(1), ledgerEntriesTtl: days(1) })
    class StillStorage {}
    @DatabaseStorage({ driver: seeing, auditLogTtl: days(1), ledgerEntriesTtl: days(1) })
    class SeeingStorage {}

    expect(uninspectableDatabaseOf(undefined)).toBeUndefined();
    expect(uninspectableDatabaseOf(assembledStorageOf(StillStorage))).toBeUndefined();
    expect(uninspectableDatabaseOf(assembledStorageOf(SeeingStorage))).toBeUndefined();
  });
});
