import { collection, Delete, Execution, Keep, None, Tenant } from "./data-map-builders.js";

/**
 * The build store's tables, and the config versions they subsume, in the records' data map (#1465, ADR-0043): what a build is and which builds are alive hold
 * no personal data (kept); the identity a root execution rests under goes with its tree (erased by tenant and execution).
 */
export const BUILD_COLLECTIONS = {
  config_versions: collection(Keep, {}, { [None]: "bundle, version, hash, snapshot, first_seen" }),
  agboss_snapshots: collection(
    Keep,
    {},
    {
      [None]: "application_name, snapshot_hash, snapshot_format_version, payload_json, created_at",
    },
  ),
  agboss_builds: collection(
    Keep,
    {},
    {
      [None]:
        "application_name, build_id, snapshot_hash, build_sequence, snapshot_format_version, registered_at",
    },
  ),
  agboss_build_instances: collection(
    Keep,
    {},
    { [None]: "application_name, instance_id, build_id, snapshot_hash, beat_at" },
  ),
  agboss_execution_builds: collection(
    Delete,
    { [Tenant]: "tenant_id", [Execution]: "root_execution_id" },
    {
      [None]:
        "tenant_id, root_execution_id, application_name, started_build_id, started_snapshot_hash, started_build_sequence, latest_build_id, latest_snapshot_hash, latest_build_sequence, unattested_reason",
    },
  ),
} as const;
