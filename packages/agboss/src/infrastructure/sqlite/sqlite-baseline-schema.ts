import type { DatabaseSync } from "node:sqlite";
import {
  CHECKPOINT_TABLES,
  ROOT_INDEXES,
  STEP_INDEX,
  UNREADABLE_STEP_INDEX,
} from "./sqlite-checkpoint-rows.js";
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
import { OUTBOUND_CALLS_SCHEMA } from "./sqlite-outbound-call-schema.js";
import { NOTICES_SCHEMA, PAUSED_RUNS_SCHEMA, PAUSES_SCHEMA } from "./sqlite-pause-schema.js";
import { SCHEDULES_SCHEMA } from "./sqlite-schedule-schema.js";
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
  EXECUTION_HISTORY_SCHEMA,
  EXECUTION_TREE_SCHEMA,
  // #1613: pure additions, so a 0.1.3 file opens with no stamp change (online-safe, #1617)
  EXECUTION_STREAM_SCHEMA,
  // #1615: pure additions too
  SCHEDULES_SCHEMA,
  MESH_REQUESTS_SCHEMA,
  RATE_LIMIT_SLOTS_SCHEMA,
  RATE_LIMIT_WINDOWS_SCHEMA,
  A2A_TASKS_SCHEMA,
  DIRECT_SCHEMA,
  // #1471: the actor index and the rewrites, and the triggers of the tables they index (the Turn store adds its own)
  ACTOR_TABLES_SCHEMA,
  BASELINE_ACTOR_TRIGGERS,
];

/**
 * Each column a later release added to a baseline table that the file's table lacks, added: keyed by
 * `PRAGMA table_info`, never by the stamp (#1529: `pending_steer` of a 0.1.2 file).
 */
function addedColumns(database: DatabaseSync): void {
  const added: readonly (readonly [table: string, column: string, type: string])[] = [
    ["agboss_tree_fences", "pending_steer", "TEXT"],
    // #1689: the trees' ends, under the stamp 111 — an older build refuses the file rather than ignore them
    ["agboss_tree_fences", "lease_ended_at", "INTEGER"],
    // #1689 review: a collected tree's last token and its collected fence row, on its id's row (never removed)
    ["execution_ids", "ended_token", "INTEGER"],
    ["execution_ids", "fence_collected", "INTEGER"],
    // #1689: the codec id of a queued payload, in the clear beside the sealed bytes
    ["root_execution_queue", "payload_codec", "TEXT"],
    // #1616: the tenant's weight in a `TenantWeighted` claim; NULL = 1
    ["child_execution_queue", "tenant_weight", "INTEGER"],
    // #1616: a claimed row that waits for its remote children, under which lease token its worker said so, and what its claim was charged; NULL = at work, nothing
    ["child_execution_queue", "is_waiting", "INTEGER"],
    ["child_execution_queue", "waiting_token", "INTEGER"],
    ["child_execution_queue", "fair_charge", "INTEGER"],
    ["root_execution_queue", "is_waiting", "INTEGER"],
    ["root_execution_queue", "waiting_token", "INTEGER"],
    ["root_execution_queue", "fair_charge", "INTEGER"],
  ];
  for (const [table, column, type] of added) {
    const columns = database.prepare(`PRAGMA table_info(${table})`).all();
    if (!columns.some((row) => row.name === column))
      database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  database.exec(EXECUTION_LEASES_ENDED_INDEX);
  // the GC of fence rows reads its candidates in the order of their lease's end (#1689): after the column exists
  database.exec(`CREATE INDEX IF NOT EXISTS agboss_tree_fences_lease_ended
    ON agboss_tree_fences (lease_ended_at, tenant_id, root_execution_id) WHERE lease_ended_at IS NOT NULL`);
}

/**
 * Creates the whole baseline schema on `database`, in one `BEGIN IMMEDIATE` transaction taken
 * first, so of two connections one creates and the other finds it done. Run by `SqliteConnection`
 * when it opens, before any repository is built: a store never creates a table of its own.
 */
export function ensureBaselineSchema(database: DatabaseSync): void {
  database.exec("BEGIN IMMEDIATE");
  try {
    for (const ddl of BASELINE_DDL) database.exec(ddl);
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
  "agboss_schedule_fires",
  "agboss_schedules",
  "agboss_tree_fences",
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
