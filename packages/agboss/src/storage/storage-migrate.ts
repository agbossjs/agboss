import { StoreError, StoreErrorKind } from "../core/error-families/store-errors.js";
import { driverOf, resolvedStorageOf, type AssembledStorage } from "./storage-assembly.js";
import {
  StorageRole,
  type StorageMigration,
  type StorageMigrationOptions,
  type StorageSchemaReport,
} from "./storage-driver.js";
import type { ResolvedSettings } from "./settings.js";

/** What `agboss db migrate` found and did: the driver's backend, its migration's outcome and the schema it left. */
export interface DatabaseMigrationRun extends StorageMigration {
  /** The driver's `backend` (`"postgres"`, `"mongodb"`). */
  readonly backend: string;
  /** What the driver said of the schema before the run; `undefined` for a driver that cannot inspect it. */
  readonly report?: StorageSchemaReport | undefined;
  /** Nothing was applied: the run only reported what it would (`--dry-run`). */
  readonly dryRun: boolean;
}

/** The database the application's `@DatabaseStorage` resolved, with the driver that serves it. */
function databaseOf(storage: AssembledStorage | undefined, processEnv: NodeJS.ProcessEnv) {
  const driver = driverOf(storage?.database?.meta, StorageRole.Database);
  if (driver === undefined) return undefined;
  const settings: ResolvedSettings | undefined = resolvedStorageOf(storage, processEnv).database;
  return { driver, settings };
}

const noSettings = (): StoreError =>
  StoreError.of(StoreErrorKind.SettingsInvalid, {
    message: "the application's database storage has no settings to migrate",
  });

/**
 * What the application's database driver says of its schema (#1624), read without changing it: `undefined` for an
 * application with no database storage or a driver that cannot inspect (`inspectSchema` absent).
 */
export async function inspectedDatabaseOf(
  storage: AssembledStorage | undefined,
  processEnv: NodeJS.ProcessEnv,
): Promise<StorageSchemaReport | undefined> {
  const found = databaseOf(storage, processEnv);
  if (found?.driver.inspectSchema === undefined) return undefined;
  if (found.settings === undefined) throw noSettings();
  return found.driver.inspectSchema(found.settings);
}

/**
 * The refusal a report makes of a migration (#1617, #1624), or `undefined` when it may go on: a schema newer than
 * this build's, one it cannot migrate, a stop-required step under `onlineOnly` on an initialised database, live
 * leases or instances before a stop-required step unless `allowLiveLeases`. An `online-safe` step and a new
 * database are never refused for what is live: nobody reads an old schema there.
 */
export function refusalOfMigration(
  report: StorageSchemaReport,
  options: Pick<StorageMigrationOptions, "allowLiveLeases" | "onlineOnly">,
): StoreError | undefined {
  const { rollout } = report;
  const where = `${report.backend} database ${report.target}`;
  if (rollout === "too-new")
    return StoreError.of(StoreErrorKind.SchemaTooNew, {
      message: `the ${where} is at schema version ${String(report.appliedVersion)}, newer than this build's ${String(report.expectedVersion)}: deploy the newer build, a migration is not rolled back`,
      applied: report.appliedVersion,
      expected: report.expectedVersion,
      store: report.backend,
    });
  if (rollout === "incompatible")
    return StoreError.of(StoreErrorKind.SchemaIncompatible, {
      message: `the ${where} is at schema version ${String(report.appliedVersion)}: this build cannot migrate it (it predates the baseline of ${String(report.expectedVersion)}); recreate or restore it`,
    });
  if (rollout === "incomplete")
    return StoreError.of(StoreErrorKind.MigrationIncomplete, {
      message: `a migration of the ${where} stopped half way: run agboss db migrate to finish it where the driver can, else repair it by hand`,
    });
  if (rollout !== "stop-required") return undefined;
  if (options.onlineOnly === true)
    return StoreError.of(StoreErrorKind.StopRequired, {
      message: `the ${where} has a pending step that needs the instances stopped (${report.pending
        .filter((step) => step.safety !== "online-safe")
        .map((step) => step.name)
        .join(", ")}): roll it out without --online-only, after the instances stop`,
    });
  if (options.allowLiveLeases) return undefined;
  if (report.liveLeases > 0)
    return StoreError.of(StoreErrorKind.LiveLeases, {
      message: `the ${where} holds ${String(report.liveLeases)} live execution leases: stop the instances, or pass --allow-live-leases`,
    });
  if (report.liveInstances > 0)
    return StoreError.of(StoreErrorKind.LiveInstances, {
      message: `the ${where} has ${String(report.liveInstances)} live instances: stop them, or pass --allow-live-leases`,
    });
  return undefined;
}

/**
 * Runs the migration of the application's `@DatabaseStorage` driver on its resolved settings
 * (#1321f): the settings are read from `processEnv` here, once, with the profile's config already
 * loaded by the caller. `undefined` when the application has no database storage or its driver
 * migrates nothing (SQLite makes its schema at open); the driver's own refusal
 * (`StoreError.LiveLeases`) passes as it is. A driver that can inspect its schema (#1624) is read first and
 * refused by `refusalOfMigration` before any step is applied; `dryRun` applies nothing.
 */
export async function migratedDatabaseOf(
  storage: AssembledStorage | undefined,
  processEnv: NodeJS.ProcessEnv,
  options: StorageMigrationOptions,
): Promise<DatabaseMigrationRun | undefined> {
  const found = databaseOf(storage, processEnv);
  const driver = found?.driver;
  if (driver?.migrate === undefined) return undefined;
  const { settings } = found ?? {};
  if (settings === undefined) throw noSettings();
  const report = await driver.inspectSchema?.(settings);
  const refusal = report === undefined ? undefined : refusalOfMigration(report, options);
  if (refusal !== undefined) throw refusal;
  const dryRun = options.dryRun === true;
  if (dryRun)
    return {
      backend: driver.backend,
      applied: (report?.pending ?? []).map((step) => step.name),
      ...(report === undefined ? {} : { report }),
      dryRun,
    };
  const { applied } = await driver.migrate(settings, options);
  return { backend: driver.backend, applied, ...(report === undefined ? {} : { report }), dryRun };
}
