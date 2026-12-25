import type { DataMap } from "./data-map.js";
import {
  collection,
  Delete,
  None,
  Owner,
  Payload,
  Root,
  Tenant,
  Thread,
} from "./data-map-builders.js";

/**
 * The reflection rollups (`ReflectionRollupRepository`, #1664): hourly counters keyed by tenant (counters and names only, no
 * person's data), the ids of the runs already counted and of those a judge scored, and the bounded reservoir of anomaly samples, whose structural trajectory and sealed preview are payloads.
 */
export const REFLECTION_ROLLUP_DATA_MAP: DataMap = {
  collections: {
    agboss_reflection_rollups: collection(
      Delete,
      { [Tenant]: "tenant_id" },
      {
        [None]:
          "tenant_id, bucket_start_ms, bucket_width_ms, workflow, build_id, profile, experiment_id, variant_id, is_shadow, metrics, expires_at",
      },
    ),
    // the ids of the runs already counted, so a repeated delivery counts once: gone with the tree, or after its expiry
    agboss_reflection_counted_runs: collection(
      Delete,
      { [Tenant]: "tenant_id", [Root]: "execution_id" },
      { [None]: "tenant_id, execution_id, run_phase, expires_at" },
    ),
    // the kept runs a judge scores or scored, so a verdict is paid once: gone with the run's data
    agboss_reflection_scores: collection(
      Delete,
      { [Tenant]: "tenant_id", [Owner]: "owner_id", [Thread]: "thread_id", [Root]: "execution_id" },
      {
        [None]:
          "tenant_id, execution_id, judge_hash, claim_id, thread_id, owner_id, state, attempts, claimed_until, passed, spend_micros, tokens, expires_at",
      },
    ),
    // the keys `scoreSample` was called under, as digests, and the counts it answered: no person's data, gone after a day
    agboss_reflection_score_requests: collection(
      Delete,
      { [Tenant]: "tenant_id" },
      {
        [None]:
          "tenant_id, request_key, request_hash, claim_id, claimed_until, spend_micros, tokens, report, expires_at",
      },
    ),
  },
};

/** The anomaly reservoir of the reflection rollups (#1664). */
export const REFLECTION_ANOMALY_DATA_MAP: DataMap = {
  collections: {
    agboss_reflection_anomalies: collection(
      Delete,
      { [Tenant]: "tenant_id", [Owner]: "owner_id", [Thread]: "thread_id", [Root]: "execution_id" },
      {
        [Payload]: "structural_summary, masked_preview",
        [None]:
          "tenant_id, anomaly_id, execution_id, thread_id, owner_id, workflow, build_id, profile, experiment_id, variant_id, is_shadow, bucket_kind, recorded_at, primary_node, error_code, spin_pattern, spend_micros, duration_ms, expires_at",
      },
    ),
  },
};

/** All of the reflection store's collections: what its classes declare. */
export const REFLECTION_DATA_MAP: DataMap = {
  collections: {
    ...REFLECTION_ROLLUP_DATA_MAP.collections,
    ...REFLECTION_ANOMALY_DATA_MAP.collections,
  },
};
