import { StoreError, StoreErrorKind } from "../core/error-families/store-errors.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import type { AGBossError } from "../core/errors.js";
import { MigrationRefusal, MigrationRefusedError } from "./migration-refused.js";
import { driverOf, resolvedStorageOf, type AssembledStorage } from "./storage-assembly.js";
import {
  MigrationSafety,
  StorageRole,
  type StorageDriver,
  type StorageMigrate,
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
  // its own settings alone: a migration needs no key of the cluster's store or the files'
  const database = storage?.database === undefined ? undefined : { database: storage.database };
  const settings: ResolvedSettings | undefined = resolvedStorageOf(database, processEnv).database;
  return { driver, settings };
}

const noSettings = (): StoreError =>
  StoreError.of(StoreErrorKind.SettingsInvalid, {
    message: "the application's database storage has no settings to migrate",
  });

/**
 * The report, its steps consistent (ADR-0044): a step that stops the older builds names no older build as a reader, or one of them
 * would open the database after it. A driver's own mistake, refused before anything is applied.
 */
function checkedReport(report: StorageSchemaReport): StorageSchemaReport {
  const wrong = [...report.applied, ...report.pending].find(
    (step) => step.safety === MigrationSafety.StopRequired && step.minReaderVersion < step.version,
  );
  if (wrong === undefined) return report;
  throw new ConfigError.Option({
    message: `the ${report.backend} storage driver's step ${wrong.name} is stop-required at version ${String(wrong.version)} and lets a reader of version ${String(wrong.minReaderVersion)} open the database: its minReaderVersion must be its own version`,
  });
}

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
  return checkedReport(await found.driver.inspectSchema(found.settings));
}

/**
 * The refusal of an `--online-only` gate for a database whose driver migrates a schema it cannot inspect (review 0.1.4, I-5):
 * whether a step is pending, and whether it needs the instances stopped, is not known. `undefined` when the driver
 * inspects, or migrates nothing — then nothing can be pending.
 */
export function uninspectableDatabaseOf(
  storage: AssembledStorage | undefined,
): MigrationRefusedError | undefined {
  const driver = driverOf(storage?.database?.meta, StorageRole.Database);
  return driver?.migrate === undefined || driver.inspectSchema !== undefined
    ? undefined
    : uninspectable(driver.backend, { onlineOnly: true });
}

/** The refusal of a schema this build cannot go on with, whatever is live: newer, unknown or half migrated. */
function unmigratable(report: StorageSchemaReport, where: string): AGBossError | undefined {
  const { rollout } = report;
  if (rollout === "too-new")
    return StoreError.of(StoreErrorKind.SchemaTooNew, {
      message: `the ${where} is at schema version ${String(report.appliedVersion)}, newer than this build's ${String(report.expectedVersion)}: deploy the newer build, a migration is not rolled back`,
      applied: report.appliedVersion,
      expected: report.expectedVersion,
      store: report.backend,
    });
  if (rollout === "incompatible")
    return new MigrationRefusedError({
      reason: MigrationRefusal.SchemaIncompatible,
      message: `the ${where} is at schema version ${String(report.appliedVersion)}: this build cannot migrate it (it predates the baseline of ${String(report.expectedVersion)}); recreate or restore it`,
    });
  if (rollout === "incomplete")
    return new MigrationRefusedError({
      reason: MigrationRefusal.MigrationIncomplete,
      message: `a migration of the ${where} stopped half way: run agboss db migrate to finish it where the driver can, else repair it by hand`,
    });
  return undefined;
}

/** What to do about live leases: the wait comes first, because it is all that a killed instance needs. */
const LEASES_HINT =
  "wait about 30 s and try again, since the lease of a stopped or killed instance runs out by itself. If they stay live, an instance still runs: stop it. Pass --allow-live-leases only when you made sure that none runs";

/** The refusal of a step that stops the readers: `onlineOnly`, or what is live while it is applied. */
function stopping(
  report: StorageSchemaReport,
  options: Pick<StorageMigrationOptions, "allowLiveLeases" | "onlineOnly">,
  where: string,
): AGBossError | undefined {
  if (options.onlineOnly === true) {
    const names = report.pending
      .filter((step) => step.safety !== MigrationSafety.OnlineSafe)
      .map((step) => step.name);
    return new MigrationRefusedError({
      reason: MigrationRefusal.StopRequired,
      message: `the ${where} has a pending step that needs the instances stopped (${names.join(", ")}): roll it out without --online-only, after the instances stop`,
    });
  }
  if (options.allowLiveLeases) return undefined;
  if (report.liveLeases > 0)
    return StoreError.of(StoreErrorKind.LiveLeases, {
      message: `the ${where} holds ${String(report.liveLeases)} live execution leases: ${LEASES_HINT}`,
    });
  if (report.liveInstances > 0)
    return new MigrationRefusedError({
      reason: MigrationRefusal.LiveInstances,
      message: `the ${where} has ${String(report.liveInstances)} live instances: stop them, or pass --allow-live-leases`,
    });
  return undefined;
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
): AGBossError | undefined {
  const where = `${report.backend} database ${report.target}`;
  const refused = unmigratable(report, where);
  if (refused !== undefined || report.rollout !== "stop-required") return refused;
  return stopping(report, options, where);
}

/**
 * Runs the migration of the application's `@DatabaseStorage` driver on its resolved settings
 * (#1321f): the settings are read from `processEnv` here, once, with the profile's config already
 * loaded by the caller. `undefined` when the application has no database storage or its driver
 * migrates nothing; the driver's own refusal
 * (`StoreError.LiveLeases`) passes as it is. A driver that can inspect its schema (#1624) is read first and
 * refused by `refusalOfMigration` before any step is applied; `dryRun` applies nothing.
 */
export async function migratedDatabaseOf(
  storage: AssembledStorage | undefined,
  processEnv: NodeJS.ProcessEnv,
  options: StorageMigrationOptions,
): Promise<DatabaseMigrationRun | undefined> {
  const found = databaseOf(storage, processEnv);
  if (found?.driver.migrate === undefined) return undefined;
  if (found.settings === undefined) throw noSettings();
  return migratedOn({ ...found, migrate: found.driver.migrate, settings: found.settings }, options);
}

/** The refusal of `onlineOnly` or `dryRun` on a driver with no `inspectSchema`: it is never forwarded on trust. */
function uninspectable(
  backend: string,
  options: Pick<StorageMigrationOptions, "onlineOnly">,
): MigrationRefusedError {
  const asked = options.onlineOnly === true ? "--online-only" : "--dry-run";
  return new MigrationRefusedError({
    reason: MigrationRefusal.Uninspectable,
    message: `the ${backend} driver cannot inspect its schema (no inspectSchema), so ${asked} cannot be honoured: it cannot say what is pending or whether a step needs the instances stopped; run without it, after the instances stop, or use a driver version that inspects`,
  });
}

/** The refusal of a run whose flags need the report its driver cannot make. */
const refusalUninspected = (
  backend: string,
  options: StorageMigrationOptions,
): MigrationRefusedError | undefined =>
  options.onlineOnly === true || options.dryRun === true
    ? uninspectable(backend, options)
    : undefined;

/** The gated migration of one database: its schema read and judged first, then applied (or only listed, on a dry run). */
async function migratedOn(
  database: {
    readonly driver: StorageDriver;
    readonly migrate: StorageMigrate;
    readonly settings: ResolvedSettings;
  },
  options: StorageMigrationOptions,
): Promise<DatabaseMigrationRun> {
  const { driver, migrate, settings } = database;
  const inspected = await driver.inspectSchema?.(settings);
  const report = inspected === undefined ? undefined : checkedReport(inspected);
  const refusal =
    report === undefined
      ? refusalUninspected(driver.backend, options)
      : refusalOfMigration(report, options);
  if (refusal !== undefined) throw refusal;
  const dryRun = options.dryRun === true;
  const applied = dryRun
    ? (report?.pending ?? []).map((step) => step.name)
    : (await migrate(settings, options)).applied;
  return { backend: driver.backend, applied, ...(report === undefined ? {} : { report }), dryRun };
}
