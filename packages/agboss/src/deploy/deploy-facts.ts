import type { StartedBuild } from "../manifest/build-status.js";
import type { AssembledApplication } from "../application/assemble.js";
import type { EnvRef } from "../environments/env-ref.js";
import { DEFAULT_DRAIN_TIMEOUT } from "../http/app-http-drain.js";
import { storageDriverOf, type StorageDriver } from "../storage/storage-driver.js";
import { kedaWakeQueryOf, type KedaWakeQuery } from "./keda-queries.js";
import type { Milliseconds } from "../units/index.js";
import type { DeployFacts, SqliteFile } from "./deploy-model.js";

/** The pool of an instance when the driver's settings say nothing: that of the SQL drivers, and of the MongoDB client. */
export const DEFAULT_POOL_SIZE = 10;
const MONGODB_POOL_SIZE = 100;

const positiveInteger = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;

type Settings = Readonly<Record<string, unknown>> | undefined;

const poolSizeOf = (backend: string | undefined, settings: Settings): number =>
  positiveInteger(settings?.poolSize) ??
  positiveInteger(settings?.max) ??
  (backend === "mongodb" ? MONGODB_POOL_SIZE : DEFAULT_POOL_SIZE);

/** The file of a SQLite driver's settings: a temporary one is not asked for its path, which would make it. */
function sqliteFileOf(settings: Settings): SqliteFile | undefined {
  if (settings?.kind !== "sqlite") return undefined;
  if (settings.isTemporary === true) return { isTemporary: true };
  const { path } = settings;
  if (typeof path === "string") return { path };
  const variable = (path as Partial<EnvRef<string>> | undefined)?.variable;
  return variable === undefined ? undefined : { variable };
}

/** The wake query of a database driver that has one (#786). */
function wakeQueryOf(
  driver: StorageDriver | undefined,
  application: string,
  primaryBuildId?: string,
): KedaWakeQuery | undefined {
  const kedaWakeQuery = driver?.kedaWakeQuery;
  if (driver === undefined || kedaWakeQuery === undefined) return undefined;
  return kedaWakeQueryOf({ ...driver, kedaWakeQuery }, { application, primaryBuildId });
}

/** What the HTTP runtime of the application is given that its manifests must agree with; the rest is the runtime's default. */
export interface DeployHttpOptions {
  /** `serveAppHttp({ drainTimeout })`. */
  readonly drainTimeout?: Milliseconds | undefined;
  /** How the application starts where it is deployed, which names its build when it is attested; absent: not known. */
  readonly build?: StartedBuild | undefined;
}

/** What the assembled application declares that its manifests must agree with (#1617). The options of the
 * HTTP runtime are the host's own code, which assembling does not run: what differs from their defaults is told in `http`. */
export function deployFactsOf(
  assembled: AssembledApplication,
  http: DeployHttpOptions = {},
): DeployFacts {
  const driver = storageDriverOf(assembled.storage?.database?.meta.driver);
  const settings = driver?.settings;
  // an attested build alone: the hash an unattested instance registers by depends on where it starts and its profile,
  // and a query of a build that never runs leaves the pool asleep over the work pinned to the real one
  const buildId = http.build?.buildId;
  return {
    applicationName: assembled.name,
    applicationVersion: assembled.version,
    shutdownTimeoutMs: assembled.shutdownTimeout,
    drainTimeoutMs: http.drainTimeout ?? DEFAULT_DRAIN_TIMEOUT,
    maxConcurrentSteps: assembled.maxConcurrentSteps,
    scaleToZero: assembled.deployment.scaleToZero,
    backend: driver?.backend,
    poolSize: poolSizeOf(driver?.backend, settings),
    sqliteFile: sqliteFileOf(settings),
    buildId,
    wakeQuery: wakeQueryOf(driver, assembled.name, buildId),
    wholeWakeQuery: wakeQueryOf(driver, assembled.name),
  };
}
