/** The storage drivers (#1321) and what they report of their schema (#1624, #1617): what a store package's driver is made with. */
export {
  defineStorageDriver,
  MigrationSafety,
  StorageRole,
  type ClusterDriver,
  type DatabaseDriver,
  type DriverSettings,
  type MigrationStepInfo,
  type ObjectDriver,
  type SchemaRolloutState,
  type StorageInspectSchema,
  type StorageSchemaReport,
  type StorageDriver,
  type StorageDriverSpec,
  type StorageMigrate,
  type StorageMigration,
  type StorageMigrationOptions,
} from "../storage/storage-driver.js";
/** The wake demand (#786): what the stores count for an autoscaler, and what a database driver gives KEDA. */
export type {
  ActiveTenantsPage,
  ChildDemandByRootPage,
  ChildDemandCounts,
  ChildDemandRootState,
  DemandQuery,
  RootChildDemandSummary,
  UnleasedRootCounts,
} from "../infrastructure/wake-demand.js";
export type { WakeDemandLeases } from "../infrastructure/wake-demand-leases.js";
export {
  WakeRefusalKind,
  WakeRefusalReason,
  type RefusalWait,
  type RefusedWork,
  type WaitingKind,
  type WaitingPage,
  type WaitingRow,
  type WakeRefusal,
  type WakeRow,
} from "../infrastructure/wake-refusals.js";
export type { StorageKedaWakeQuery } from "../deploy/keda-queries.js";
/** The settings a connection reads once its application started. */
export {
  CLUSTER_SETTINGS,
  DATABASE_SETTINGS,
  DEFAULT_WATCH_LIVENESS,
  OBJECT_SETTINGS,
  type DriverTimeouts,
  type ResolvedSettings,
} from "../storage/settings.js";
