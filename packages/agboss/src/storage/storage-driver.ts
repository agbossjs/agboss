import type { Class, Provider } from "../components/injection.js";
import type { ResolvedSettings } from "./settings.js";
import type { StorageKedaWakeQuery } from "../deploy/keda-queries.js";

/**
 * A storage driver (#1321): the value `@DatabaseStorage`, `@ClusterStorage` and `@ObjectStorage` take
 * as `driver` — what `SqliteDriver({ path })`, `S3Driver({ bucket })` and a store package's
 * `PostgresDriver({ url })` return. It carries the driver's options (`settings`, with `env(…)` /
 * `secret(…)` references still in them — read once, at start) and what the container creates for
 * its role (`providers`: the store classes and what their connection needs). Built only by
 * `defineStorageDriver`, so a literal is not a driver.
 */

/** What a storage component is for. */
export enum StorageRole {
  /** The durable rows: records, ledger, pauses, history, fenced effects, … (`@DatabaseStorage`). */
  Database = "database",
  /** The rows that coordinate instances: leases, the child queue, rate limits (`@ClusterStorage`). */
  Cluster = "cluster",
  /** The files (`@ObjectStorage`). */
  Objects = "objects",
}

declare const driverBrand: unique symbol;

/** The options of a driver, as its connection reads them once resolved; `kind` names the driver. */
export interface DriverSettings {
  readonly kind: string;
  readonly [option: string]: unknown;
}

/** One storage driver for the role `TRole`. */
export interface StorageDriver<TRole extends StorageRole = StorageRole> {
  readonly [driverBrand]: true;
  readonly role: TRole;
  /**
   * The backend its stores declare (`static store = { backend }`): `"sqlite"`, `"postgres"`,
   * `"in-memory"` — what assembly checks the lease and fencing stores share.
   */
  readonly backend: string;
  /** A line for `agboss describe`: where it points, never a secret. */
  readonly describes: string;
  /** Its options; resolved with the process's variables when the application starts. */
  readonly settings: DriverSettings;
  /** What the container creates for its role: the store classes, then the classes and values they need. */
  readonly providers: readonly Provider[];
  /**
   * Of its `providers`, the stores of the rows that coordinate instances — the lease store, the
   * child queue, the rate limits —: a `@ClusterStorage` takes their place when the application has one.
   */
  readonly coordinationStores?: readonly Class[] | undefined;
  /**
   * An object driver that keeps its files in the application's own database — over the pool of its
   * `@DatabaseStorage`, with no connection of its own (`PostgresObjectDriver()` with no `url`): the backend of the database
   * driver it shares (`"postgres"`). `[storage.object-driver-needs-database]` when the application's database is another.
   * A driver with its own connection, or that needs none, leaves it out.
   */
  readonly needsDatabaseBackend?: string | undefined;
  /** A database driver's durable lease store: where a cluster's lease keeps its ids and its marks. */
  readonly leaseStore?: Class | undefined;
  /**
   * A database driver's migration (#1321f): what `agboss migrate db` runs on the settings of the
   * application's driver — resolved after its profile's config is loaded, so a profile's driver is
   * the one migrated. It refuses with `StoreError.LiveLeases` (`store.live-leases`) while leases are
   * live unless `allowLiveLeases`. A driver with none is
   * not migrated; SQLite's does what the first open of its file does, by hand.
   */
  readonly migrate?: StorageMigrate | undefined;
  /**
   * What the schema of the driver's database is, read without changing it (#1624, #1617): `agboss db status`
   * and `agboss db check`. A driver with none cannot say, and its migration is not gated by what it would apply.
   */
  readonly inspectSchema?: StorageInspectSchema | undefined;
  /**
   * A database driver's KEDA wake query (#786): what an autoscaler asks the database at zero pods, over the driver's own
   * tables. A driver with none cannot scale to zero without an instance to ask (`kedaWakeQueryOf` refuses it).
   */
  readonly kedaWakeQuery?: StorageKedaWakeQuery | undefined;
}

/** Whether a migration step lets the previous build (N-1) go on reading and writing while it is applied (#1617, ADR-0034). */
export enum MigrationSafety {
  /**
   * Expand: the N-1 build stays correct while it is applied and after — its erasures complete, its fences hold, it starts again —,
   * not merely without an error.
   */
  OnlineSafe = "online-safe",
  /** Contract, or not annotated (fail-closed): the instances stop before it is applied. */
  StopRequired = "stop-required",
}

/** One step of a driver's migration, applied or pending. */
export interface MigrationStepInfo {
  readonly version: number;
  readonly name: string;
  readonly safety: MigrationSafety;
  /** The oldest build that reads the database once the step is applied: a `StopRequired` step's is its own `version`, never less. */
  readonly minReaderVersion: number;
}

/** Where a database stands against this build's schema. */
export type SchemaRolloutState =
  | "current"
  | "uninitialized"
  | "online-safe"
  | "stop-required"
  | "too-new"
  | "incompatible"
  | "incomplete";

/** What a driver says of its database's schema: never a secret, never a connection password. */
export interface StorageSchemaReport {
  readonly backend: string;
  /** A non-secret label of the target: `"postgres (schema public)"`, `"mongodb (database agboss)"`, `"sqlite (.agboss/app.sqlite)"`. */
  readonly target: string;
  readonly baseline?: string | undefined;
  readonly appliedVersion: number;
  readonly expectedVersion: number;
  /** The oldest build that reads the database as it is (#1617), when the driver stamps one: a database above this build's version is `current` for it when this is at most its own. */
  readonly minReaderVersion?: number | undefined;
  readonly applied: readonly MigrationStepInfo[];
  readonly pending: readonly MigrationStepInfo[];
  readonly liveLeases: number;
  readonly liveInstances: number;
  readonly rollout: SchemaRolloutState;
}

/** A database driver's schema read: its settings as resolved, the report of what the database is at. */
export type StorageInspectSchema = (settings: ResolvedSettings) => Promise<StorageSchemaReport>;

/** What `agboss migrate db` gives a database driver's migration (#1321f). */
export interface StorageMigrationOptions {
  /**
   * Migrate although leases are live (`--allow-live-leases`): only the command line says so — never a
   * setting of the driver or the environment, which a running application reads.
   */
  readonly allowLiveLeases: boolean;
  /** Apply only what the previous build survives (`--online-only`): a `stop-required` step is refused before any is applied. */
  readonly onlineOnly?: boolean | undefined;
  /** Report what would be applied and apply nothing (`--dry-run`). */
  readonly dryRun?: boolean | undefined;
}

/** What a database driver's migration did: the names of the steps it applied, none when it was current. */
export interface StorageMigration {
  readonly applied: readonly string[];
}

/** A database driver's migration: its settings as resolved, its schema brought to this version. */
export type StorageMigrate = (
  settings: ResolvedSettings,
  options: StorageMigrationOptions,
) => Promise<StorageMigration>;

/** The driver of `@DatabaseStorage`. */
export type DatabaseDriver = StorageDriver<StorageRole.Database>;
/** The driver of `@ClusterStorage`. */
export type ClusterDriver = StorageDriver<StorageRole.Cluster>;
/** The driver of `@ObjectStorage`. */
export type ObjectDriver = StorageDriver<StorageRole.Objects>;

/** What a driver package gives `defineStorageDriver`. */
export type StorageDriverSpec<TRole extends StorageRole> = Omit<
  StorageDriver<TRole>,
  typeof driverBrand
>;

const DRIVERS = new WeakSet<object>();

/** Makes a driver: what a store package's `PostgresDriver(…)` returns. */
export function defineStorageDriver<TRole extends StorageRole>(
  spec: StorageDriverSpec<TRole>,
): StorageDriver<TRole> {
  const driver = Object.freeze({ ...spec }) as StorageDriver<TRole>;
  DRIVERS.add(driver);
  return driver;
}

/** Whether `value` was made by `defineStorageDriver`, and for which role. */
export const storageDriverOf = (value: unknown): StorageDriver | undefined =>
  typeof value === "object" && value !== null && DRIVERS.has(value)
    ? (value as StorageDriver)
    : undefined;
