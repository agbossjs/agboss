/**
 * The baseline 0.1.1 tables of a SQLite file whose stores keep their DDL out of the repositories: one
 * `CREATE … IF NOT EXISTS` string each, run by `ensureBaselineSchema` when the connection opens
 * (`sqlite-baseline-schema.ts`). Edited in place — there are no migration steps (0.1.0 has no users).
 */

export const RATE_LIMIT_SLOTS_SCHEMA = `CREATE TABLE IF NOT EXISTS rate_limit_slots (
  slot_id TEXT PRIMARY KEY, slot_key TEXT NOT NULL, holder_instance_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS rate_limit_slots_key ON rate_limit_slots(slot_key, expires_at);`;

/** The rate limiter's windows and pauses (#266 S58, #265 S52). */
export const RATE_LIMIT_WINDOWS_SCHEMA = `CREATE TABLE IF NOT EXISTS rate_limit_window_entries (
  window_key TEXT NOT NULL, counted_at INTEGER NOT NULL, amount REAL NOT NULL);
CREATE INDEX IF NOT EXISTS rate_limit_window_entries_key
  ON rate_limit_window_entries(window_key, counted_at);
CREATE TABLE IF NOT EXISTS rate_limit_pauses (
  pause_key TEXT PRIMARY KEY, paused_until INTEGER NOT NULL);`;

export const AUDIT_EVENTS_SCHEMA = `CREATE TABLE IF NOT EXISTS execution_lease_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, root_execution_id TEXT NOT NULL,
  occurred_at INTEGER NOT NULL, record TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS execution_lease_events_tree
  ON execution_lease_events (tenant_id, root_execution_id, occurred_at, id);
CREATE INDEX IF NOT EXISTS execution_lease_events_occurred ON execution_lease_events (occurred_at);`;

export const CHILD_QUEUE_SCHEMA = `CREATE TABLE IF NOT EXISTS child_execution_queue (
  tenant_id TEXT NOT NULL, execution_id TEXT NOT NULL, root_execution_id TEXT NOT NULL,
  parent_execution_id TEXT NOT NULL, root_workflow TEXT NOT NULL, workflow TEXT NOT NULL,
  depth INTEGER NOT NULL, status TEXT NOT NULL, run TEXT NOT NULL, queued_at INTEGER NOT NULL,
  instance_id TEXT, claimed_at INTEGER, ended_at INTEGER, failure TEXT,
  placement TEXT, exclude_instance_id TEXT,
  build_id TEXT, snapshot_hash TEXT, build_sequence INTEGER, entry_key TEXT, tenant_weight INTEGER,
  is_waiting INTEGER, waiting_token INTEGER, fair_charge INTEGER,
  PRIMARY KEY (tenant_id, execution_id));
CREATE INDEX IF NOT EXISTS child_execution_queue_claims
  ON child_execution_queue (status, depth DESC, queued_at);
CREATE INDEX IF NOT EXISTS child_execution_queue_by_root
  ON child_execution_queue (tenant_id, root_execution_id);
CREATE INDEX IF NOT EXISTS child_execution_queue_running
  ON child_execution_queue (tenant_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS child_execution_queue_isolated
  ON child_execution_queue (tenant_id, depth DESC, queued_at, execution_id) WHERE status = 'queued' AND placement = 'isolated-worker';
CREATE INDEX IF NOT EXISTS child_execution_queue_tenants
  ON child_execution_queue (depth DESC, tenant_id, queued_at, execution_id) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS child_execution_queue_oldest
  ON child_execution_queue (depth DESC, queued_at, execution_id) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS child_execution_queue_open_tenants
  ON child_execution_queue (tenant_id) WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS child_execution_queue_demand_roots
  ON child_execution_queue (tenant_id, root_execution_id) WHERE status IN ('queued', 'running');`;

/**
 * The durable queue of root executions (#1614, `RootExecutionQueueRepository`): one row per accepted root, its payload
 * (input, contexts) sealed when a `piiSecret` is set. A business key is unique per tenant while its digest is kept, and a
 * schedule slot (#1615) once.
 */
export const ROOT_QUEUE_SCHEMA = `CREATE TABLE IF NOT EXISTS root_execution_queue (
  tenant_id TEXT NOT NULL, execution_id TEXT NOT NULL, thread_id TEXT NOT NULL, owner_id TEXT,
  workflow TEXT NOT NULL, start_name TEXT NOT NULL, status TEXT NOT NULL, payload TEXT,
  tenant_weight INTEGER NOT NULL, queued_at INTEGER NOT NULL,
  instance_id TEXT, claimed_at INTEGER, ended_at INTEGER,
  build_id TEXT, snapshot_hash TEXT, build_sequence INTEGER,
  idempotency_key_digest TEXT, fingerprint TEXT, idempotency_expires_at INTEGER,
  schedule_slot_key TEXT, target_build_id TEXT, target_profile TEXT, experiment_id TEXT,
  variant_id TEXT, is_shadow_dry_run INTEGER, source_execution_id TEXT, erased INTEGER NOT NULL DEFAULT 0, payload_codec TEXT,
  PRIMARY KEY (tenant_id, execution_id));
CREATE UNIQUE INDEX IF NOT EXISTS root_execution_queue_key
  ON root_execution_queue (tenant_id, idempotency_key_digest) WHERE idempotency_key_digest IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS root_execution_queue_slot
  ON root_execution_queue (schedule_slot_key) WHERE schedule_slot_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS root_execution_queue_claims
  ON root_execution_queue (status, tenant_id, queued_at);
CREATE INDEX IF NOT EXISTS root_execution_queue_thread
  ON root_execution_queue (tenant_id, thread_id, status);
CREATE INDEX IF NOT EXISTS root_execution_queue_running
  ON root_execution_queue (tenant_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS root_execution_queue_oldest
  ON root_execution_queue (queued_at, execution_id) WHERE status = 'queued' AND erased = 0 AND is_shadow_dry_run IS NOT 1;
CREATE INDEX IF NOT EXISTS root_execution_queue_shadows
  ON root_execution_queue (queued_at, execution_id) WHERE status = 'queued' AND erased = 0 AND is_shadow_dry_run = 1;
CREATE INDEX IF NOT EXISTS root_execution_queue_tenants
  ON root_execution_queue (tenant_id, queued_at, execution_id)
  WHERE status = 'queued' AND erased = 0 AND is_shadow_dry_run IS NOT 1;
CREATE INDEX IF NOT EXISTS root_execution_queue_open_tenants
  ON root_execution_queue (tenant_id) WHERE status IN ('queued', 'running') AND is_shadow_dry_run IS NOT 1;
CREATE INDEX IF NOT EXISTS root_execution_queue_experiment
  ON root_execution_queue (experiment_id, variant_id, ended_at) WHERE experiment_id IS NOT NULL AND ended_at IS NOT NULL;`;

/**
 * What each level of the two queues keeps for the fair claim (#1616) — a level is a queue and a depth, `root` always 1 —: of each tenant
 * its virtual time and how many claims it made; and the level's own virtual time, in a table of its own that no tenant id can name, with
 * the sums of the waiting tenants' shares it moves by. Under the stamp 114, which no
 * older build opens.
 */
export const TENANT_QUEUE_STATE_SCHEMA = `CREATE TABLE IF NOT EXISTS tenant_queue_state (
  tenant_id TEXT NOT NULL, queue TEXT NOT NULL, depth INTEGER NOT NULL, virtual_time INTEGER NOT NULL,
  claimed_total INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (tenant_id, queue, depth));
CREATE TABLE IF NOT EXISTS queue_system_time (
  queue TEXT NOT NULL, depth INTEGER NOT NULL, virtual_time INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (queue, depth));
CREATE TABLE IF NOT EXISTS queue_waiting_shares (
  queue TEXT NOT NULL, depth INTEGER NOT NULL, is_weighted INTEGER NOT NULL, tenants INTEGER NOT NULL, shares INTEGER NOT NULL,
  claims_left INTEGER NOT NULL, PRIMARY KEY (queue, depth, is_weighted));`;

/**
 * The execution streams (#1613): a head per tree (the ring buffer's first and last sequence, whether the tree ended, when its
 * stream may go) and its events, the event as JSON beside the columns it is read and erased by. Pure additions to a file a
 * 0.1.3 build opens: `CREATE … IF NOT EXISTS`, no stamp change, a build that does not know them never touches them.
 */
export const EXECUTION_STREAM_SCHEMA = `CREATE TABLE IF NOT EXISTS execution_stream_heads (
  tenant_id TEXT NOT NULL, root_execution_id TEXT NOT NULL, thread_id TEXT NOT NULL, owner_id TEXT,
  first_seq INTEGER NOT NULL, last_seq INTEGER NOT NULL, is_terminal INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, expires_at INTEGER,
  PRIMARY KEY (tenant_id, root_execution_id));
CREATE INDEX IF NOT EXISTS execution_stream_heads_expiry ON execution_stream_heads (expires_at);
CREATE INDEX IF NOT EXISTS execution_stream_heads_thread ON execution_stream_heads (tenant_id, thread_id);
CREATE INDEX IF NOT EXISTS execution_stream_heads_owner ON execution_stream_heads (tenant_id, owner_id);
CREATE TABLE IF NOT EXISTS execution_stream_events (
  tenant_id TEXT NOT NULL, root_execution_id TEXT NOT NULL, thread_id TEXT NOT NULL, owner_id TEXT,
  seq INTEGER NOT NULL, execution_id TEXT NOT NULL, parent_execution_id TEXT, workflow TEXT NOT NULL,
  at TEXT NOT NULL, event TEXT NOT NULL,
  PRIMARY KEY (tenant_id, root_execution_id, seq));
CREATE INDEX IF NOT EXISTS execution_stream_events_thread ON execution_stream_events (tenant_id, thread_id);
CREATE INDEX IF NOT EXISTS execution_stream_events_owner ON execution_stream_events (tenant_id, owner_id);`;

export const MESH_REQUESTS_SCHEMA = `CREATE TABLE IF NOT EXISTS mesh_requests (
  tenant_id TEXT NOT NULL, peer TEXT NOT NULL, idempotency_key TEXT NOT NULL,
  tool TEXT NOT NULL, request_hash TEXT NOT NULL, attempt_id TEXT NOT NULL,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, locked_until TEXT NOT NULL, response TEXT,
  PRIMARY KEY (tenant_id, peer, idempotency_key));
CREATE INDEX IF NOT EXISTS mesh_requests_expires ON mesh_requests (expires_at);`;

/**
 * One row per root execution: its record as JSON beside the columns its queries filter and page by
 * (#1030) — the start in UTC milliseconds (the keyset position with the tenant and the execution
 * id), the workflow, the route's signature, the status, and how many pieces of feedback and anomaly
 * marks it has, and whether its payloads were compacted (#865).
 */
export const EXECUTION_HISTORY_SCHEMA = `CREATE TABLE IF NOT EXISTS execution_history (
  tenant_id TEXT NOT NULL, execution_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  started_at TEXT NOT NULL, started_ms INTEGER NOT NULL, ended_at TEXT,
  workflow TEXT NOT NULL, route TEXT NOT NULL, status TEXT NOT NULL,
  feedback_count INTEGER NOT NULL, anomaly_count INTEGER NOT NULL, payload_compacted INTEGER NOT NULL,
  record TEXT NOT NULL,
  PRIMARY KEY (tenant_id, execution_id));
CREATE INDEX IF NOT EXISTS execution_history_keyset ON execution_history (started_ms, tenant_id, execution_id);
CREATE INDEX IF NOT EXISTS execution_history_tenant_keyset ON execution_history (tenant_id, started_ms, execution_id);
CREATE INDEX IF NOT EXISTS execution_history_workflow_keyset ON execution_history (workflow, started_ms, tenant_id, execution_id);
CREATE INDEX IF NOT EXISTS execution_history_route_keyset ON execution_history (route, started_ms, tenant_id, execution_id);
CREATE INDEX IF NOT EXISTS execution_history_feedback ON execution_history (started_ms, tenant_id, execution_id) WHERE feedback_count > 0;
CREATE INDEX IF NOT EXISTS execution_history_anomaly ON execution_history (started_ms, tenant_id, execution_id) WHERE anomaly_count > 0;
CREATE INDEX IF NOT EXISTS execution_history_thread ON execution_history (tenant_id, thread_id);
CREATE INDEX IF NOT EXISTS execution_history_ended ON execution_history (ended_at);
CREATE INDEX IF NOT EXISTS execution_history_compactable ON execution_history (ended_at) WHERE payload_compacted = 0 AND feedback_count = 0 AND anomaly_count = 0;`;

export const EXECUTION_TREE_SCHEMA = `CREATE TABLE IF NOT EXISTS execution_tree_keys (
  tenant_id TEXT NOT NULL, root_execution_id TEXT NOT NULL, tree_key TEXT NOT NULL,
  value TEXT NOT NULL, PRIMARY KEY (tenant_id, root_execution_id, tree_key));`;

/** One counter per budget, scope key and period; the last limits per budget and scope key (`max_spend_usd` or `max_tokens` may be NULL: a token-only or a USD-only budget, #1318). */
export const COST_LEDGER_SCHEMA = `CREATE TABLE IF NOT EXISTS cost_ledger (
  budget TEXT NOT NULL, scope TEXT NOT NULL, scope_key TEXT NOT NULL, period TEXT NOT NULL,
  spent_usd REAL NOT NULL, tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (budget, scope, scope_key, period));
CREATE TABLE IF NOT EXISTS cost_ledger_max_spend (
  budget TEXT NOT NULL, scope TEXT NOT NULL, scope_key TEXT NOT NULL, max_spend_usd REAL,
  max_tokens INTEGER, PRIMARY KEY (budget, scope, scope_key));
CREATE TABLE IF NOT EXISTS cost_ledger_entries (
  ledger_id TEXT NOT NULL PRIMARY KEY, made_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS cost_ledger_entries_made_at ON cost_ledger_entries (made_at);
CREATE TABLE IF NOT EXISTS cost_ledger_entries_pruned (
  id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1), pruned_before INTEGER NOT NULL);`;

/**
 * The scopes' marks and the results (#500); the marks are every fenced store's of the file. A row's
 * `expires_at` (#1317) is when the sweep may remove it, `NULL` = never (`Ttl.Forever`).
 */
export const FENCED_EFFECTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS fenced_effect_marks (
  scope_key TEXT PRIMARY KEY, highest_token INTEGER NOT NULL, stored_at INTEGER NOT NULL,
  expires_at INTEGER);
CREATE TABLE IF NOT EXISTS fenced_effect_results (
  scope_key TEXT NOT NULL, idempotency_key TEXT NOT NULL, name TEXT NOT NULL,
  token INTEGER NOT NULL, stored_at INTEGER NOT NULL, result TEXT, expires_at INTEGER,
  tenant_id TEXT NOT NULL, root_execution_id TEXT NOT NULL, owner_id TEXT, thread_id TEXT,
  erased INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_key, idempotency_key, name));
CREATE TABLE IF NOT EXISTS fenced_effect_business_results (
  tenant_id TEXT NOT NULL, name TEXT NOT NULL, business_key TEXT NOT NULL,
  token INTEGER NOT NULL, stored_at INTEGER NOT NULL, result TEXT, facts TEXT,
  expires_at INTEGER, root_execution_id TEXT NOT NULL, owner_id TEXT, thread_id TEXT,
  erased INTEGER NOT NULL DEFAULT 0, undo_state TEXT, undo_begun_by TEXT, relied_by TEXT,
  PRIMARY KEY (tenant_id, name, business_key));
CREATE INDEX IF NOT EXISTS fenced_effect_results_by_owner_step
  ON fenced_effect_results (tenant_id, idempotency_key, name);
CREATE INDEX IF NOT EXISTS fenced_effect_results_tree
  ON fenced_effect_results (tenant_id, root_execution_id);
CREATE INDEX IF NOT EXISTS fenced_effect_business_results_tree
  ON fenced_effect_business_results (tenant_id, root_execution_id);
CREATE INDEX IF NOT EXISTS fenced_effect_marks_expiry ON fenced_effect_marks (expires_at);
CREATE INDEX IF NOT EXISTS fenced_effect_results_expiry ON fenced_effect_results (expires_at);
CREATE INDEX IF NOT EXISTS fenced_effect_business_results_expiry
  ON fenced_effect_business_results (expires_at);`;

/**
 * Every execution id handed out (#591), by the id alone, in the lease store's file: inserted once,
 * never removed. `root_execution_id` is the tree the id belongs to (a root's own, #1471): an erasure
 * resolves every execution of a tree from it.
 */
export const EXECUTION_IDS_SCHEMA = `CREATE TABLE IF NOT EXISTS execution_ids (
  execution_id TEXT NOT NULL PRIMARY KEY, tenant_id TEXT NOT NULL, root_execution_id TEXT NOT NULL,
  ended_token INTEGER, fence_collected INTEGER);
CREATE INDEX IF NOT EXISTS execution_ids_tree ON execution_ids (tenant_id, root_execution_id);`;
