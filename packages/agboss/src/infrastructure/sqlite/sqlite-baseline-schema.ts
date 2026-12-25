import type { DatabaseSync } from "node:sqlite";
import {
  CHECKPOINT_TABLES,
  ROOT_INDEXES,
  STEP_INDEX,
  UNREADABLE_STEP_INDEX,
} from "./sqlite-checkpoint-rows.js";
import { EXPERIMENT_SCHEMA } from "./sqlite-experiment-rows.js";
import { DIRECT_SCHEMA } from "./sqlite-a2a-direct-message-rows.js";
import { SCHEMA as A2A_TASKS_SCHEMA } from "./sqlite-a2a-task-rows.js";
import { STATUS_TRANSITIONS_SCHEMA } from "../../turns/index.js";
import {
  ERASURE_SCHEMA,
  EXECUTION_LEASES_ENDED_INDEX,
  EXECUTION_LEASES_SCHEMA,
  TREE_FENCES_HELD_INDEX,
  TREE_FENCES_SCHEMA,
} from "./sqlite-lease-schema.js";
import { ACTOR_TABLES_SCHEMA, BASELINE_ACTOR_TRIGGERS } from "../../core/actors/sqlite-actors.js";
import { REFLECTION_SCHEMA } from "./sqlite-reflection-schema.js";
import { OUTBOUND_CALLS_SCHEMA } from "./sqlite-outbound-call-schema.js";
import { WAKE_REFUSALS_SCHEMA } from "./sqlite-wake-refusals.js";
import { FILE_REWRITES_SCHEMA, isWithoutDebts, seedRewrites } from "./sqlite-rewrite.js";
import { NOTICES_SCHEMA, PAUSED_RUNS_SCHEMA, PAUSES_SCHEMA } from "./sqlite-pause-schema.js";
import { SCHEDULES_ADDED, SCHEDULES_SCHEMA } from "./sqlite-schedule-schema.js";
import {
  AUDIT_EVENTS_SCHEMA,
  CHILD_QUEUE_SCHEMA,
  COST_LEDGER_SCHEMA,
  EXECUTION_HISTORY_SCHEMA,
  EXECUTION_IDS_SCHEMA,
  EXECUTION_STREAM_SCHEMA,
  EXECUTION_TREE_SCHEMA,
  FENCED_EFFECTS_SCHEMA,
  MESH_REQUESTS_SCHEMA,
  RATE_LIMIT_SLOTS_SCHEMA,
  RATE_LIMIT_WINDOWS_SCHEMA,
  ROOT_QUEUE_SCHEMA,
  TENANT_QUEUE_STATE_SCHEMA,
} from "./sqlite-tables.js";

/**
 * Every table and index of the 0.1.2 SQLite schema, in one place — the 0.1.2 baseline. Each
 * statement is `CREATE … IF NOT EXISTS`, so it is idempotent and keyed by the file's shape (never
 * by the stamp of `agboss_schema`): a run again, a crash half way and two processes opening one
 * file all end in the same schema. A later release that changes a table adds a shape-keyed step
 * here (a `PRAGMA table_info` / `sqlite_master` check inside the same transaction), never a branch
 * in a repository. A file a 0.1.0 or 0.1.1 build wrote is not read or migrated.
 */
const BASELINE_DDL: readonly string[] = [
  EXECUTION_LEASES_SCHEMA,
  TREE_FENCES_SCHEMA,
  ERASURE_SCHEMA,
  TREE_FENCES_HELD_INDEX,
  STATUS_TRANSITIONS_SCHEMA,
  EXECUTION_IDS_SCHEMA,
  FENCED_EFFECTS_SCHEMA,
  OUTBOUND_CALLS_SCHEMA,
  AUDIT_EVENTS_SCHEMA,
  CHECKPOINT_TABLES,
  `${STEP_INDEX};\n${UNREADABLE_STEP_INDEX};\n${ROOT_INDEXES}`,
  PAUSED_RUNS_SCHEMA,
  PAUSES_SCHEMA,
  NOTICES_SCHEMA,
  COST_LEDGER_SCHEMA,
  CHILD_QUEUE_SCHEMA,
  ROOT_QUEUE_SCHEMA,
  TENANT_QUEUE_STATE_SCHEMA,
  // #1664: under the stamp 115, stop-required: an older build's erasure would leave these rows (ADR-0044)
  REFLECTION_SCHEMA,
  EXECUTION_HISTORY_SCHEMA,
  EXECUTION_TREE_SCHEMA,
  // #1613: under the stamp of #1614 and stop-required with it: 0.1.3 would leave these rows behind an erasure (ADR-0044)
  EXECUTION_STREAM_SCHEMA,
  // #1665: under `EXPERIMENTS_STAMP`, stop-required: an older build's erasure would leave the sticky pins (ADR-0044)
  EXPERIMENT_SCHEMA,
  // #1615: under the same stamp: no released build knows these tables
  SCHEDULES_SCHEMA,
  // #786: a table no older build reads or writes, stamp 112 (online-safe)
  WAKE_REFUSALS_SCHEMA,
  MESH_REQUESTS_SCHEMA,
  RATE_LIMIT_SLOTS_SCHEMA,
  RATE_LIMIT_WINDOWS_SCHEMA,
  A2A_TASKS_SCHEMA,
  DIRECT_SCHEMA,
  // #1471: the actor index and the rewrites, and the triggers of the tables they index (the Turn store adds its own)
  ACTOR_TABLES_SCHEMA,
  BASELINE_ACTOR_TRIGGERS,
  // #1471: under the stamp 114
  FILE_REWRITES_SCHEMA,
];

/** Each column a later release added to a baseline table. */
const ADDED_COLUMNS: readonly (readonly [table: string, column: string, type: string])[] = [
  ["agboss_tree_fences", "pending_steer", "TEXT"],
  // the undos begun on the tree and a stop of a held one, in one order with its stop
  ["agboss_tree_fences", "undos", "TEXT"],
  ["agboss_tree_fences", "is_held_stop", "INTEGER NOT NULL DEFAULT 0"],
  // #786: when a hold's policy acts next; NULL on a hold raised before, until a worker's look plans it
  ["agboss_tree_fences", "hold_action_at", "INTEGER"],
  // #1689: the trees' ends, under the stamp 111 — an older build refuses the file rather than ignore them
  ["agboss_tree_fences", "lease_ended_at", "INTEGER"],
  // #1621: the source of a live fork — an older build, which refuses the file by its stamp, would erase the source and leave the fork
  ["agboss_tree_fences", "forked_from", "TEXT"],
  // #1689 review: a collected tree's last token and its collected fence row, on its id's row (never removed)
  ["execution_ids", "ended_token", "INTEGER"],
  ["execution_ids", "fence_collected", "INTEGER"],
  // #1689: the codec id of a queued payload, in the clear beside the sealed bytes
  ["root_execution_queue", "payload_codec", "TEXT"],
  // #1665: the execution a shadow run repeats; no released build has the table without it
  ["root_execution_queue", "source_execution_id", "TEXT"],
  // #1616: the tenant's weight in a `TenantWeighted` claim; NULL = 1
  ["child_execution_queue", "tenant_weight", "INTEGER"],
  // #1616: a claimed row that waits for its remote children, under which lease token its worker said so, and what its claim was charged; NULL = at work, nothing
  ["child_execution_queue", "is_waiting", "INTEGER"],
  ["child_execution_queue", "waiting_token", "INTEGER"],
  ["child_execution_queue", "fair_charge", "INTEGER"],
  ["root_execution_queue", "is_waiting", "INTEGER"],
  ["root_execution_queue", "waiting_token", "INTEGER"],
  ["root_execution_queue", "fair_charge", "INTEGER"],
  // #1621: the undo of an effect under a business key and who relies on it — an older build refuses the file, it would ignore them
  ["outbound_calls", "undo_state", "TEXT"],
  ["outbound_calls", "undo_begun_by", "TEXT"],
  ["outbound_calls", "relied_by", "TEXT"],
  ["fenced_effect_business_results", "undo_state", "TEXT"],
  ["fenced_effect_business_results", "undo_begun_by", "TEXT"],
  ["fenced_effect_business_results", "relied_by", "TEXT"],
  ...SCHEDULES_ADDED,
];

const hasColumn = (database: DatabaseSync, table: string, column: string): boolean =>
  database
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => row.name === column);

/**
 * Each column of `ADDED_COLUMNS` that the file's table lacks, added: keyed by `PRAGMA table_info`, never by the stamp
 * (#1529: `pending_steer` of a 0.1.2 file).
 */
function addedColumns(database: DatabaseSync): void {
  for (const [table, column, type] of ADDED_COLUMNS)
    if (!hasColumn(database, table, column))
      database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  database.exec(EXECUTION_LEASES_ENDED_INDEX);
  // the GC of fence rows reads its candidates in the order of their lease's end (#1689): after the column exists
  database.exec(`CREATE INDEX IF NOT EXISTS agboss_tree_fences_lease_ended
    ON agboss_tree_fences (lease_ended_at, tenant_id, root_execution_id) WHERE lease_ended_at IS NOT NULL`);
  // the forks of a tree (#1621): what an erasure follows and the GC of fence rows asks about each candidate
  database.exec(`CREATE INDEX IF NOT EXISTS agboss_tree_fences_forked_from
    ON agboss_tree_fences (tenant_id, forked_from, root_execution_id) WHERE forked_from IS NOT NULL`);
  // the marks a sweep of them has set and not settled yet: a handful, whatever the number of ids
  database.exec(`CREATE INDEX IF NOT EXISTS execution_ids_fence_marks
    ON execution_ids (fence_collected) WHERE fence_collected > 0`);
}

/**
 * Creates the whole baseline schema on `database`, in one `BEGIN IMMEDIATE` transaction taken
 * first, so of two connections one creates and the other finds it done. Run by `SqliteConnection`
 * when it opens, before any repository is built: a store never creates a table of its own.
 */
export function ensureBaselineSchema(database: DatabaseSync): void {
  database.exec("BEGIN IMMEDIATE");
  try {
    const owesOne = isWithoutDebts(database);
    for (const ddl of BASELINE_DDL) database.exec(ddl);
    seedRewrites(database, owesOne);
    addedColumns(database);
    database.exec("COMMIT");
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  }
}

/**
 * The tables the baseline creates: what `checkedSchemaVersion` asks a file about — a file holding
 * any of them is not new. A test creates the baseline and compares this list with the file's
 * tables, so it cannot drift from the DDL above.
 */
export const BASELINE_TABLES: readonly string[] = [
  "a2a_direct_messages",
  "a2a_messages",
  "a2a_tasks",
  "agboss_actor_index",
  "agboss_actor_rewrites",
  "agboss_erasure_blocks",
  "agboss_erasure_jobs",
  "agboss_experiment_sticky_pins",
  "agboss_experiments",
  "agboss_file_rewrites",
  "agboss_reflection_anomalies",
  "agboss_reflection_counted_runs",
  "agboss_reflection_rollups",
  "agboss_reflection_score_requests",
  "agboss_reflection_scores",
  "agboss_schedule_erased_tenants",
  "agboss_schedule_fires",
  "agboss_schedules",
  "agboss_tree_fences",
  "agboss_wake_refusals",
  "checkpoint_writes",
  "checkpoints",
  "child_execution_queue",
  "cost_ledger",
  "cost_ledger_entries",
  "cost_ledger_entries_pruned",
  "cost_ledger_max_spend",
  "execution_history",
  "execution_ids",
  "execution_lease_events",
  "execution_leases",
  "execution_stream_events",
  "execution_stream_heads",
  "execution_tree_keys",
  "fenced_effect_business_results",
  "fenced_effect_marks",
  "fenced_effect_results",
  "mesh_requests",
  "outbound_calls",
  "pause_assignees",
  "pause_notices",
  "paused_executions",
  "pauses",
  "queue_system_time",
  "queue_waiting_shares",
  "rate_limit_pauses",
  "rate_limit_slots",
  "rate_limit_window_entries",
  "root_execution_queue",
  "tenant_queue_state",
  "thread_status_transitions",
];

/**
 * Whether the file has every table and column of the baseline. A stamp alone does not say it: the stamp is written first, in a
 * transaction of its own, so a process killed between the two leaves a stamped file without them; the next open adds them.
 */
export function hasWholeBaseline(database: DatabaseSync): boolean {
  const tables = new Set(
    database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name),
  );
  return (
    BASELINE_TABLES.every((table) => tables.has(table)) &&
    ADDED_COLUMNS.every(([table, column]) => hasColumn(database, table, column))
  );
}
