import { AGBossError, type AGBossErrorOptions } from "../core/errors.js";

/** Why a migration was refused before any step was applied (#1624, #1617). */
export enum MigrationRefusal {
  /** A pending step needs the instances stopped, and `onlineOnly` was asked. */
  StopRequired = "stop-required",
  /** A step that stops the readers, and instances are live. */
  LiveInstances = "live-instances",
  /** The schema is one this build cannot migrate: it predates the baseline or is no agboss schema. */
  SchemaIncompatible = "schema-incompatible",
  /** A migration stopped half way. */
  MigrationIncomplete = "migration-incomplete",
  /** `onlineOnly` or `dryRun` was asked of a driver that cannot inspect its schema: it cannot say what is pending or whether a step stops the readers. */
  Uninspectable = "uninspectable",
}

/** What a refused migration takes (#906: one options bag): why, and the words that say what to do. */
export interface MigrationRefusedOptions extends AGBossErrorOptions {
  readonly reason: MigrationRefusal;
  readonly message: string;
}

/**
 * A database migration refused after its schema was read, with nothing applied (#1624): `reason` says why. A schema
 * newer than this build's is `StoreError.SchemaTooNew` and live leases `StoreError.LiveLeases`, as a driver's own
 * refusals are.
 */
export class MigrationRefusedError extends AGBossError {
  static override readonly code = "store.migration-refused" as const;
  declare readonly code: typeof MigrationRefusedError.code;
  override name = "MigrationRefusedError";
  readonly reason: MigrationRefusal;

  constructor(options: MigrationRefusedOptions) {
    const { reason, message, ...rest } = options;
    super(message, { ...rest, details: { reason } });
    this.reason = reason;
  }
}
