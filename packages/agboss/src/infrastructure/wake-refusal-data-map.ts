import { collection, Delete, None, Root, Tenant } from "./data-map-builders.js";

/** The refusals of work (#786) in the leases' data map: ids, codes and instants; a tree's go with its end and its erasure. */
export const WAKE_REFUSAL_COLLECTIONS = {
  agboss_wake_refusals: collection(
    Delete,
    { [Tenant]: "tenant_id", [Root]: "root_execution_id" },
    {
      [None]:
        "tenant_id, kind, row_id, application_name, build_id, root_execution_id, build_sequence, row_version, reason, attempts, refused_at, next_attempt_at",
    },
  ),
} as const;
