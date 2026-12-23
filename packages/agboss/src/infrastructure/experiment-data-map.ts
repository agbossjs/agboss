import type { DataMap } from "./data-map.js";
import { collection, Delete, Keep, None, Owner, Tenant, Thread } from "./data-map-builders.js";

/**
 * The online experiments (`ExperimentRepository`, #1665). An experiment names profiles, builds and weights — no person — so
 * it is kept. A sticky pin names the thread, owner or tenant a variant was assigned to: an erasure of that scope deletes it.
 */
export const EXPERIMENT_DATA_MAP: DataMap = {
  collections: {
    agboss_experiments: collection(
      Keep,
      {},
      { [None]: "experiment_id, workflow, tenant_scope, status, version, expires_at, doc" },
    ),
    agboss_experiment_sticky_pins: collection(
      Delete,
      { [Tenant]: "tenant_id", [Owner]: "owner_id", [Thread]: "thread_id" },
      {
        [None]:
          "tenant_id, experiment_id, subject_kind, subject_key, variant_id, thread_id, owner_id, created_at",
      },
    ),
  },
};
