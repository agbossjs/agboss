/**
 * The data map of each of the framework's store contracts (#1470, ADR-0037): the collections a
 * store keeps, named as the SQLite file names its tables, what each column holds, what erasure
 * does to the rows and which column carries each key. The built-in in-memory and SQLite stores
 * declare these; a store package (PostgreSQL, MongoDB, Redis) declares its own over its own names.
 * A column is classified once: a new column without an entry here fails the store conformance suite.
 */

import type { DataMap } from "./data-map.js";
import { ACTOR_COLLECTIONS } from "./actor-data-map.js";
import { BUILD_COLLECTIONS } from "./build-data-map.js";
import {
  Payload,
  Identity,
  Amount,
  None,
  Delete,
  ClearField,
  Keep,
  Tenant,
  Owner,
  Thread,
  Root,
  Execution,
  collection,
} from "./data-map-builders.js";

/** Records, threads, summaries, pause answers and the thread status history (`ExecutionRecordRepository`). */
export const EXECUTION_RECORD_DATA_MAP: DataMap = {
  collections: {
    threads: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "id" },
      { [None]: "id, bundle, created_at, tenant_id, last_active_at, is_swept" },
    ),
    thread_owners: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "thread_id", [Owner]: "owner" },
      { [None]: "tenant_id, thread_id, owner" },
    ),
    terns: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "thread_id", [Execution]: "run_id" },
      {
        [Payload]: "task, replyWith, stop_reason, steps",
        [Amount]: "cost_usd",
        [None]:
          "id, thread_id, bundle, created_at, status, route, prompt_version, model_version, replay_of, config_version, config_hash, run_id, tenant_id",
      },
    ),
    summaries: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "thread_id" },
      {
        [Payload]: "text",
        [Amount]: "cost_usd",
        [None]:
          "id, tenant_id, thread_id, bundle, from_tern, to_tern, from_seq, to_seq, turns, created_at, compaction",
      },
    ),
    ...BUILD_COLLECTIONS,
    pause_answers: collection(
      Delete,
      { [Tenant]: "tenant_id", [Root]: "root_execution_id" },
      { [Payload]: "record", [None]: "tenant_id, root_execution_id, step_key, asked_at" },
      ["record"],
    ),
    thread_status_transitions: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "thread_id" },
      {
        [Identity]: "actor",
        [Payload]: "reason",
        [None]: "tenant_id, thread_id, seq, from_status, to_status, trigger, lease_token, at",
      },
      ["actor"],
    ),
  },
};

/** The cost ledger: amounts and opaque scope keys, no payload (`CostLedgerRepository`). */
export const COST_LEDGER_DATA_MAP: DataMap = {
  collections: {
    cost_ledger: collection(
      Keep,
      {},
      { [Amount]: "spent_usd, tokens", [None]: "budget, scope, scope_key, period" },
    ),
    cost_ledger_max_spend: collection(
      Keep,
      {},
      { [Amount]: "max_spend_usd, max_tokens", [None]: "budget, scope, scope_key" },
    ),
    cost_ledger_entries: collection(Keep, {}, { [None]: "ledger_id, made_at" }),
    cost_ledger_entries_pruned: collection(Keep, {}, { [None]: "id, pruned_before" }),
  },
};

/** Paused runs, pauses, their assignees and notices (`PausedExecutionRepository`). */
export const PAUSED_EXECUTION_DATA_MAP: DataMap = {
  collections: {
    paused_executions: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "thread_id", [Execution]: "run_id" },
      {
        [Payload]: "run",
        [None]: "tenant_id, thread_id, run_id, workflow_version, config_hash, paused_at",
      },
      ["run"],
    ),
    pauses: collection(
      Delete,
      { [Tenant]: "tenant_id", [Root]: "root_execution_id" },
      {
        [Payload]: "pause, answer, resolution",
        [None]:
          "tenant_id, pause_id, step_key, root_execution_id, status, is_sent, resolved_at, expires_at, remind_at, target, next_poll_at, poll_claimed_until, seq",
      },
      ["pause", "answer", "resolution"],
    ),
    pause_assignees: collection(Delete, {}, { [Identity]: "assignee", [None]: "seq" }, [
      "assignee",
    ]),
    // an owner's or a thread's erasure reaches them through their pause, by (tenant_id, pause_id) (D139)
    pause_notices: collection(
      Delete,
      { [Tenant]: "tenant_id" },
      {
        [Payload]: "notices, problem",
        // `recipient` is a configured channel's or listener's name (`channel:<name>`, `listener:<name>`), never an actor
        [None]:
          "tenant_id, pause_id, recipient, delivered, attempts, next_attempt_at, head_written_at, is_dead, claim_token, claimed_until",
      },
    ),
    ...ACTOR_COLLECTIONS,
  },
};

/** Leases, the tree-fence row and the minted execution ids: opaque ids, fence state and marks (`ExecutionLeaseRepository`). */
export const EXECUTION_LEASE_DATA_MAP: DataMap = {
  collections: {
    execution_leases: collection(
      Keep,
      { [Tenant]: "tenant_id", [Root]: "root_execution_id" },
      {
        [None]:
          "tenant_id, root_execution_id, holder_instance_id, lease_epoch, expires_at, released, yielded",
      },
    ),
    agboss_tree_fences: collection(
      ClearField,
      {
        [Tenant]: "tenant_id",
        [Root]: "root_execution_id",
        [Owner]: "owner_id",
        [Thread]: "thread_id",
      },
      {
        [Payload]: "external_pause_reason, pending_steer",
        [None]:
          "tenant_id, root_execution_id, cancel_requested_at, stop_requested_at, stop_mode, is_externally_paused, external_pause_mode, fenced_through_token, erased_at, held_at, lift_at, hold_epoch, hold_reason, hold_build, hold_action_at, owner_id, thread_id",
      },
    ),
    agboss_erasure_jobs: collection(
      Keep,
      { [Tenant]: "tenant_id", [Owner]: "owner_id", [Thread]: "thread_id" },
      {
        // `sealed_actor_id`: the actor id of an actor job as AEAD ciphertext, NULL as soon as the job ends (#1453 decision 118)
        [None]:
          "job_id, tenant_id, kind, selector_key, owner_id, thread_id, actor_hash, sealed_actor_id, status, options, state, created_at, epoch, lease_until",
      },
    ),
    agboss_erasure_blocks: collection(
      Keep,
      { [Tenant]: "tenant_id", [Owner]: "owner_id", [Thread]: "thread_id" },
      { [None]: "job_id, tenant_id, kind, owner_id, thread_id" },
    ),
    // the refusals of work (#786): ids, codes and instants; a tree's go with its end and its erasure
    agboss_wake_refusals: collection(
      Delete,
      { [Tenant]: "tenant_id", [Root]: "root_execution_id" },
      {
        [None]:
          "tenant_id, kind, row_id, application_name, build_id, root_execution_id, build_sequence, row_version, reason, attempts, refused_at, next_attempt_at",
      },
    ),
    execution_ids: collection(
      Keep,
      { [Tenant]: "tenant_id", [Execution]: "execution_id", [Root]: "root_execution_id" },
      { [None]: "execution_id, tenant_id, root_execution_id" },
    ),
  },
};

/** The keys of a tree (`ExecutionTreeRepository`). */
export const EXECUTION_TREE_DATA_MAP: DataMap = {
  collections: {
    execution_tree_keys: collection(
      Delete,
      { [Tenant]: "tenant_id", [Root]: "root_execution_id" },
      { [Payload]: "value", [None]: "tenant_id, root_execution_id, tree_key" },
    ),
  },
};

/** The agent loop's checkpoints and their writes, sealed or not (`BaseCheckpointSaver`). */
export const CHECKPOINT_DATA_MAP: DataMap = {
  collections: {
    checkpoints: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "thread_id", [Root]: "root_id" },
      {
        [Payload]: "checkpoint, metadata",
        [None]:
          "thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, checkpoint_type, metadata_type, tenant_id, root_id, step",
      },
    ),
    checkpoint_writes: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "thread_id", [Root]: "root_id" },
      {
        [Payload]: "value",
        [None]:
          "thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, value_type, tenant_id, root_id",
      },
    ),
  },
};
