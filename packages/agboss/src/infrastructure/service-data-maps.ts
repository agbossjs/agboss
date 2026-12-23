/**
 * The data map of the services' store contracts (#1470, ADR-0037): mesh requests, A2A tasks and
 * messages, files, fenced effects, the audit log, outbound calls, rate limits, the child queue and
 * the execution history. The rest are in `store-data-maps.ts`.
 */

import type { DataMap } from "./data-map.js";
import {
  Payload,
  Amount,
  None,
  Delete,
  PayloadTombstone,
  Keep,
  Tenant,
  Owner,
  Thread,
  Root,
  Execution,
  collection,
} from "./data-map-builders.js";

/** The mesh MCP requests and their responses (`MeshRequestRepository`): tenant-keyed. */
export const MESH_REQUEST_DATA_MAP: DataMap = {
  collections: {
    mesh_requests: collection(
      Delete,
      { [Tenant]: "tenant_id" },
      {
        [Payload]: "response",
        [None]:
          "tenant_id, peer, idempotency_key, tool, request_hash, attempt_id, created_at, expires_at, locked_until",
      },
    ),
  },
};

/** A2A tasks and their messages (`A2ATaskRepository`). */
export const A2A_TASK_DATA_MAP: DataMap = {
  collections: {
    // the context of a task is the thread it was started for, its id the tree's root (D139)
    a2a_tasks: collection(
      Delete,
      { [Tenant]: "tenant_id", [Owner]: "owner_id", [Thread]: "context_id", [Root]: "task_id" },
      {
        [Payload]: "status",
        [None]:
          "endpoint, tenant_id, task_id, owner_id, context_id, skill, state, version, accepted_at, status_at, caller_peer, mesh_body_hash",
      },
    ),
    // a thread's erasure reaches them through their task, by (tenant_id, task_id) (D139)
    a2a_messages: collection(
      Delete,
      { [Tenant]: "tenant_id", [Owner]: "owner_id" },
      {
        [Payload]: "reply",
        [None]: "endpoint, tenant_id, owner_id, message_id, request_hash, task_id, saved_at",
      },
    ),
  },
};

/** The direct-reply A2A messages (`A2ADirectMessageRepository`). */
export const A2A_DIRECT_MESSAGE_DATA_MAP: DataMap = {
  collections: {
    a2a_direct_messages: collection(
      Delete,
      { [Tenant]: "tenant_id", [Owner]: "owner_id", [Thread]: "context_id" },
      {
        [Payload]: "reply",
        [None]:
          "endpoint, tenant_id, owner_id, message_id, request_hash, skill, context_id, state, attempt_id, calls_model, created_at, started_at, expires_at, caller_peer, mesh_body_hash, completed_at",
      },
    ),
  },
};

/** The files: bytes under the root execution or attempt that owns them (`FileRepository`). */
export const FILE_DATA_MAP: DataMap = {
  collections: {
    files: collection(
      Delete,
      { [Tenant]: "tenant_id", [Execution]: "file_owner_id" },
      { [Payload]: "bytes", [None]: "tenant_id, file_owner_id, file_id, metadata" },
    ),
  },
};

/** The results of fenced effects: keys and marks stay, results are nulled (`FencedEffectRepository`). */
export const FENCED_EFFECT_DATA_MAP: DataMap = {
  collections: {
    fenced_effect_marks: collection(
      Keep,
      {},
      { [None]: "scope_key, highest_token, stored_at, expires_at" },
    ),
    fenced_effect_results: collection(
      PayloadTombstone,
      {
        [Tenant]: "tenant_id",
        [Root]: "root_execution_id",
        [Owner]: "owner_id",
        [Thread]: "thread_id",
      },
      {
        [Payload]: "result",
        [None]:
          "scope_key, idempotency_key, name, token, stored_at, expires_at, tenant_id, root_execution_id, owner_id, thread_id, erased",
      },
    ),
    fenced_effect_business_results: collection(
      PayloadTombstone,
      {
        [Tenant]: "tenant_id",
        [Root]: "root_execution_id",
        [Owner]: "owner_id",
        [Thread]: "thread_id",
      },
      {
        [Payload]: "result, facts",
        [None]:
          "tenant_id, name, business_key, token, stored_at, expires_at, root_execution_id, owner_id, thread_id, erased",
      },
    ),
  },
};

/** The audit log of lease takeovers: opaque identities and tokens only (`ExecutionAuditLogRepository`). */
export const EXECUTION_AUDIT_LOG_DATA_MAP: DataMap = {
  collections: {
    execution_lease_events: collection(
      Keep,
      { [Tenant]: "tenant_id", [Root]: "root_execution_id" },
      { [None]: "id, tenant_id, root_execution_id, occurred_at, record" },
    ),
  },
};

/** The outbound calls: keys and marks stay, requests and results are nulled (`OutboundCallRepository`). */
export const OUTBOUND_CALL_DATA_MAP: DataMap = {
  collections: {
    outbound_calls: collection(
      PayloadTombstone,
      {
        [Tenant]: "tenant_id",
        [Root]: "root_execution_id",
        [Owner]: "owner_id",
        [Thread]: "thread_id",
      },
      {
        [Payload]: "record",
        [None]:
          "scope_key, idempotency_key, name, tenant_id, root_execution_id, status, expires_at, business_key, seq, owner_id, thread_id, erased",
      },
    ),
  },
};
/** The rate limiter's slots, windows and pauses: counters and opaque keys (`RateLimitRepository`). */
export const RATE_LIMIT_DATA_MAP: DataMap = {
  collections: {
    rate_limit_slots: collection(
      Keep,
      {},
      { [None]: "slot_id, slot_key, holder_instance_id, expires_at" },
    ),
    rate_limit_window_entries: collection(
      Keep,
      {},
      { [Amount]: "amount", [None]: "window_key, counted_at" },
    ),
    rate_limit_pauses: collection(Keep, {}, { [None]: "pause_key, paused_until" }),
  },
};

/** The finished executions' history, with its embedded approvals (`ExecutionHistoryRepository`). */
export const EXECUTION_HISTORY_DATA_MAP: DataMap = {
  collections: {
    execution_history: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "thread_id", [Execution]: "execution_id" },
      {
        [Payload]: "record",
        [None]:
          "tenant_id, execution_id, thread_id, started_at, started_ms, ended_at, workflow, route, status, feedback_count, anomaly_count, payload_compacted",
      },
      ["record"],
    ),
  },
};

/** The child executions' queue (`ChildExecutionQueueRepository`). */
export const CHILD_EXECUTION_QUEUE_DATA_MAP: DataMap = {
  collections: {
    child_execution_queue: collection(
      Delete,
      { [Tenant]: "tenant_id", [Root]: "root_execution_id" },
      {
        [Payload]: "run, failure",
        [None]:
          "tenant_id, execution_id, root_execution_id, parent_execution_id, root_workflow, workflow, depth, status, queued_at, instance_id, claimed_at, ended_at, placement, exclude_instance_id, build_id, snapshot_hash, build_sequence, entry_key",
      },
    ),
  },
};

/**
 * The root executions' queue (`RootExecutionQueueRepository`, #1614). A row with a business key is tombstoned (`payload` nulled,
 * `erased` raised, the key kept until `idempotency_expires_at` so a replay is refused rather than served); a row without one is
 * deleted outright — the repository's `eraseData` does both.
 */
export const ROOT_EXECUTION_QUEUE_DATA_MAP: DataMap = {
  collections: {
    root_execution_queue: collection(
      PayloadTombstone,
      {
        [Tenant]: "tenant_id",
        [Root]: "execution_id",
        [Owner]: "owner_id",
        [Thread]: "thread_id",
      },
      {
        [Payload]: "payload",
        [None]:
          "tenant_id, execution_id, thread_id, owner_id, workflow, start_name, status, tenant_weight, queued_at, instance_id, claimed_at, ended_at, build_id, snapshot_hash, build_sequence, idempotency_key_digest, fingerprint, idempotency_expires_at, schedule_slot_key, target_build_id, target_profile, experiment_id, variant_id, is_shadow_dry_run, erased, payload_codec",
      },
    ),
  },
};

/**
 * The reflection rollups (`ReflectionRollupRepository`, #1664): hourly counters keyed by tenant (counters and names only, no
 * person's data), and the bounded reservoir of anomaly samples, whose structural trajectory and sealed preview are payloads.
 */
export const REFLECTION_ROLLUP_DATA_MAP: DataMap = {
  collections: {
    agboss_reflection_rollups: collection(
      Delete,
      { [Tenant]: "tenant_id" },
      {
        [None]:
          "tenant_id, bucket_start_ms, workflow, build_id, profile, experiment_id, variant_id, is_shadow, bucket_width_ms, metrics, expires_at",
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
          "tenant_id, anomaly_id, execution_id, thread_id, owner_id, workflow, build_id, profile, experiment_id, variant_id, bucket_kind, recorded_at, primary_node, error_code, spin_pattern, spend_micros, duration_ms, expires_at",
      },
    ),
  },
};

/** Both of the reflection store's collections: what its classes declare. */
export const REFLECTION_DATA_MAP: DataMap = {
  collections: {
    ...REFLECTION_ROLLUP_DATA_MAP.collections,
    ...REFLECTION_ANOMALY_DATA_MAP.collections,
  },
};
