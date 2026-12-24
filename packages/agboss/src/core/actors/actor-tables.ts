import { ActorShape } from "./actor-shapes.js";

/**
 * The actor index and the rewrite table of a SQLite file (#1471, ADR-0037, #1453 decisions 118 and 122).
 *
 * `agboss_actor_index (tenant_id, actor_id, store, ref)` says which rows of the actor-bearing tables name
 * which actor, so an anonymisation reads the rows of one actor by an index and never scans a table. A row's
 * `ref` is `json_array(<its key columns>)`, always made by SQLite itself (the statements below and the triggers
 * build it the same way). A store writes the index in the statement group that writes the row — the same
 * transaction, so a crash leaves both or neither — and an `AFTER DELETE` trigger on each table drops what a
 * deleted row indexed (a retention sweep, an erasure by owner or thread, a cancel). `agboss_actor_rewrites
 * (tenant_id, lookup_hash, pseudonym, anonymise_org_id, key_checks)` records each anonymised actor by the one-way
 * lookup hash — under every key the writer held — and the key checks of those keys: what the write guard reads so a
 * run that was in flight never writes a raw id back, and refuses when no key it holds can read a rewrite.
 */

export const ACTOR_INDEX_TABLE = "agboss_actor_index";
export const ACTOR_REWRITES_TABLE = "agboss_actor_rewrites";

/** The two tables, created wherever one of the tables can be (the baseline and the Turn store's migration). */
export const ACTOR_TABLES_SCHEMA = `CREATE TABLE IF NOT EXISTS ${ACTOR_INDEX_TABLE} (
  tenant_id TEXT NOT NULL, actor_id TEXT NOT NULL, store TEXT NOT NULL, ref TEXT NOT NULL,
  UNIQUE (tenant_id, actor_id, store, ref));
CREATE INDEX IF NOT EXISTS ${ACTOR_INDEX_TABLE}_by_actor ON ${ACTOR_INDEX_TABLE} (tenant_id, actor_id, store);
CREATE INDEX IF NOT EXISTS ${ACTOR_INDEX_TABLE}_by_ref ON ${ACTOR_INDEX_TABLE} (tenant_id, store, ref);
CREATE TABLE IF NOT EXISTS ${ACTOR_REWRITES_TABLE} (
  tenant_id TEXT NOT NULL, lookup_hash TEXT NOT NULL, pseudonym TEXT NOT NULL,
  anonymise_org_id INTEGER NOT NULL, key_checks TEXT NOT NULL, PRIMARY KEY (tenant_id, lookup_hash)) WITHOUT ROWID;`;

/** A table that names actors: how its rows are keyed, and the JSON columns that hold the actor ids. */
export interface ActorTable {
  /** The table's name, and the `store` of its index rows. */
  readonly store: string;
  /** The key columns after `tenant_id`: a row's `ref` is `json_array` of them. */
  readonly keys: readonly string[];
  /** The columns that hold a JSON text with actor ids, and the shape of each. */
  readonly columns: readonly { readonly name: string; readonly shape: ActorShape }[];
}

export const PAUSES_ACTORS: ActorTable = {
  store: "pauses",
  keys: ["pause_id"],
  columns: [
    { name: "pause", shape: ActorShape.Pause },
    { name: "answer", shape: ActorShape.PauseAnswer },
  ],
};
export const PAUSED_RUNS_ACTORS: ActorTable = {
  store: "paused_executions",
  keys: ["thread_id"],
  columns: [{ name: "run", shape: ActorShape.PausedRun }],
};
/** A pause's mailboxes: one index row set per pause (a mailbox's `recipient` is an actor id as well). */
export const NOTICES_ACTORS: ActorTable = {
  store: "pause_notices",
  keys: ["pause_id"],
  columns: [{ name: "notices", shape: ActorShape.Notices }],
};
export const ANSWERS_ACTORS: ActorTable = {
  store: "pause_answers",
  keys: ["root_execution_id", "step_key"],
  columns: [{ name: "record", shape: ActorShape.AnswerRecord }],
};
export const TRANSITIONS_ACTORS: ActorTable = {
  store: "thread_status_transitions",
  keys: ["thread_id", "seq"],
  columns: [{ name: "actor", shape: ActorShape.Transition }],
};
export const HISTORY_ACTORS: ActorTable = {
  store: "execution_history",
  keys: ["execution_id"],
  columns: [{ name: "record", shape: ActorShape.History }],
};
/** The outbound calls: the operator who settled one (#1843). */
export const OUTBOUND_CALLS_ACTORS: ActorTable = {
  store: "outbound_calls",
  keys: ["seq"],
  columns: [{ name: "record", shape: ActorShape.OutboundCall }],
};

/**
 * The `AFTER DELETE` trigger of one table: the index rows of a deleted row go with it. A mailbox's rows are one
 * index entry per pause, kept until the pause's last mailbox is gone.
 */
export const actorTriggerOf = (table: ActorTable, when = ""): string => {
  const ref = `json_array(${table.keys.map((key) => `OLD.${key}`).join(", ")})`;
  return `CREATE TRIGGER IF NOT EXISTS ${ACTOR_INDEX_TABLE}_${table.store}_delete AFTER DELETE ON ${table.store} ${when} BEGIN
  DELETE FROM ${ACTOR_INDEX_TABLE} WHERE tenant_id = OLD.tenant_id AND store = '${table.store}' AND ref = ${ref};
END;`;
};

/** Who settled the call of a row; `NULL` for nobody, and in a record that is no JSON. */
const settledBy = (row: "OLD" | "NEW"): string =>
  `CASE WHEN json_valid(${row}.record) THEN json_extract(${row}.record, '$.settlement.actor') END`;

/** A call that loses its settlement's actor, sent again or erased, is a row that names nobody: its index rows go in that write. */
const UNSETTLED_TRIGGER = `CREATE TRIGGER IF NOT EXISTS ${ACTOR_INDEX_TABLE}_outbound_calls_unsettled AFTER UPDATE OF record ON outbound_calls
WHEN ${settledBy("OLD")} IS NOT NULL AND ${settledBy("NEW")} IS NULL BEGIN
  DELETE FROM ${ACTOR_INDEX_TABLE} WHERE tenant_id = OLD.tenant_id AND store = 'outbound_calls' AND ref = json_array(OLD.seq);
END;`;

/** The triggers of the tables of the baseline file (the Turn store adds its own two). */
export const BASELINE_ACTOR_TRIGGERS = [
  PAUSES_ACTORS,
  PAUSED_RUNS_ACTORS,
  HISTORY_ACTORS,
  TRANSITIONS_ACTORS,
  OUTBOUND_CALLS_ACTORS,
]
  .map((table) => actorTriggerOf(table))
  .concat(
    UNSETTLED_TRIGGER,
    actorTriggerOf(
      NOTICES_ACTORS,
      "WHEN NOT EXISTS (SELECT 1 FROM pause_notices WHERE tenant_id = OLD.tenant_id AND pause_id = OLD.pause_id)",
    ),
  )
  .join("\n");

/** The Turn store's two tables. */
export const TURN_ACTOR_TRIGGERS = [ANSWERS_ACTORS, TRANSITIONS_ACTORS]
  .map((table) => actorTriggerOf(table))
  .join("\n");
