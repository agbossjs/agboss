import { StoreError, StoreErrorKind } from "../core/error-families/store-errors.js";
import type { DatabaseDriver, DriverSettings } from "../storage/storage-driver.js";

/** What a KEDA scaler asks the database at zero pods (#786), when no instance is there to be asked. */
export interface KedaWakeQueryOptions {
  /** Only what needs this build (#1665): the ScaledObject of a canary's pool. Never beside `primaryBuildId`. */
  readonly buildId?: string | undefined;
  /**
   * The build the primary pool runs: of the queued roots those pinned to it or to no build, and every other source whole.
   * With neither build the query counts every queued root: it may wake a pool for one pinned to another build, and never
   * sleeps over work.
   */
  readonly primaryBuildId?: string | undefined;
  /**
   * `@Application({ name })`: whose due schedules count (#1615). It is given, not looked up by the build, for a build that no
   * worker has started yet is not registered. Without it those of every application on the database count: a pool may start
   * for another's, and never sleeps over its own. A canary's query counts none.
   */
  readonly application?: string | undefined;
}

/** A wake query as its KEDA scaler takes it. */
export interface KedaWakeQuery {
  /** The KEDA trigger's `type`. */
  readonly scaler: "postgresql" | "mysql" | "mongodb";
  /**
   * The query: one number, above 0 when a worker is needed. It reads the database alone, so the trees whose lease a cluster
   * keeps are counted as unleased, and so is every running root and child: a pool that works is never scaled to zero under
   * a tree it holds.
   */
  readonly query: string;
  /** The collection a MongoDB trigger names. */
  readonly collection?: string | undefined;
  /** The database a MongoDB trigger names (`dbName`); the SQL scalers take theirs from the connection. */
  readonly database?: string | undefined;
}

/** A database driver's wake query over its own tables, named by its settings (a schema, a table prefix); never a secret. */
export type StorageKedaWakeQuery = (
  settings: DriverSettings,
  options: KedaWakeQueryOptions,
) => KedaWakeQuery;

/** A build id and an application's name go into a query's text: only what no database reads as syntax. */
const LITERAL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;

/** What KEDA cannot do without and `made` does not say. */
function lackingOf(made: KedaWakeQuery): string | undefined {
  if (made.query.trim() === "") return "a query";
  if (made.scaler !== "mongodb") return undefined;
  if (made.collection === undefined) return "a collection";
  return made.database === undefined ? "a database" : undefined;
}

/**
 * The wake query of a database driver (#786). The query is the driver's own, tested against its database; a driver that has
 * none is refused (`store.deployment-unsupported`): without it a pool must keep one worker.
 */
export function kedaWakeQueryOf(
  driver: Pick<DatabaseDriver, "backend" | "settings" | "kedaWakeQuery">,
  options: KedaWakeQueryOptions = {},
): KedaWakeQuery {
  const builds = [options.buildId, options.primaryBuildId].filter((id) => id !== undefined);
  if (builds.length > 1)
    throw StoreError.of(StoreErrorKind.SettingsInvalid, {
      message: "a wake query is one pool's: give buildId (a canary) or primaryBuildId, not both",
    });
  if (builds.some((id) => !LITERAL.test(id)))
    throw StoreError.of(StoreErrorKind.SettingsInvalid, {
      message: "a wake query takes a build id of letters, digits and . _ : - only",
    });
  if (options.application !== undefined && !LITERAL.test(options.application))
    throw StoreError.of(StoreErrorKind.SettingsInvalid, {
      message: "a wake query takes an application's name of letters, digits and . _ : - only",
    });
  if (driver.kedaWakeQuery === undefined)
    throw StoreError.of(StoreErrorKind.DeploymentUnsupported, {
      message: `the ${driver.backend} driver has no KEDA wake query: keep minReplicaCount at 1, or scale on app.readClusterDemand()`,
    });
  const made = driver.kedaWakeQuery(driver.settings, options);
  const lacking = lackingOf(made);
  if (lacking !== undefined)
    throw StoreError.of(StoreErrorKind.DeploymentUnsupported, {
      message: `the ${driver.backend} driver gave a KEDA wake query without ${lacking}`,
    });
  return made;
}
