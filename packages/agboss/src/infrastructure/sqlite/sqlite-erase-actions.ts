import type { DatabaseSync } from "node:sqlite";
import { DataKind, ErasureAction, type DataMapCollection } from "../data-map.js";
import type { Where } from "./sqlite-erase-select.js";

/** What an erasure does to the rows of one collection of a SQLite file (#1471, ADR-0037): deletes, tombstones or clears them. */

/** The path of `field` when the record holds no object there: what it holds instead is nobody's to read, so it goes whole. */
const goesWhole = (field: string): string =>
  `CASE json_type(record, '$.${field}') WHEN 'object' THEN '$.result' ELSE '$.${field}' END`;

/** A call's record without its result, cost, who settled it and why, and without a failure or a settlement that is none (#1843). */
const CLEARED_CALL = `json_remove(record, '$.result', '$.cost', '$.settlement.actor', '$.settlement.reason', ${goesWhole("failure")}, ${goesWhole("settlement")})`;

/**
 * What a payload tombstone sets (#1471): the key, the mark and the row stay, every payload goes and `erased`
 * is raised, so a replay of the key is refused (`EffectErasedError`) before anything is compared. An
 * outbound call's record is one JSON object whose other fields (its status, attempt and owner) are what its
 * readers and the double-charge protection need: its request, result, failure text and who settled it and why are cleared in it;
 * one that is no JSON, or no call, goes whole, for nobody can say what it holds (it was unreadable before).
 */
const TOMBSTONES: Readonly<Record<string, string>> = {
  fenced_effect_results: "result = NULL, erased = 1",
  fenced_effect_business_results: "result = NULL, facts = NULL, erased = 1, relied_by = NULL",
  // a root still queued, parked (#1890) or running when its scope is erased ends here (no claim takes it, no worker's end reaches it) so it
  // never counts as waiting or running, and its ended row is cleaned up with its key's time; what a schedule's slot leaves is a
  // marker that names nobody: its key is the application's name, the schedule's and the slot's time
  root_execution_queue: `payload = NULL, erased = 1,
    owner_id = CASE WHEN schedule_slot_key IS NULL THEN owner_id END,
    thread_id = CASE WHEN schedule_slot_key IS NULL THEN thread_id ELSE '' END,
    ended_at = CASE WHEN status IN ('queued', 'running') OR (status = 'paused' AND ended_at IS NULL)
      THEN COALESCE(ended_at, queued_at) ELSE ended_at END,
    status = CASE WHEN status IN ('queued', 'running') OR (status = 'paused' AND ended_at IS NULL) THEN 'cancelled' ELSE status END`,
  outbound_calls: `erased = 1, relied_by = NULL, record = CASE WHEN NOT json_valid(record) THEN '{}'
    WHEN json_type(record, '$.name') IS NOT 'text' OR json_type(record, '$.status') IS NOT 'text' THEN '{}'
    WHEN json_type(record, '$.failure') IS NOT 'object' THEN json_set(${CLEARED_CALL}, '$.request', '')
    ELSE json_set(${CLEARED_CALL}, '$.request', '', '$.failure.message', '') END`,
};

/** The assignments that make a tombstone of a row of `name`. */
export const tombstoneOf = (name: string): string => TOMBSTONES[name] ?? "erased = 1";

/**
 * The rows of a tombstoned collection that are deleted all the same (#1614): a queued root with neither a business key nor a
 * schedule's slot has nothing a replay would be refused by, so it goes outright; one with either is tombstoned.
 */
const DELETED_ANYWAY: Readonly<Record<string, string>> = {
  root_execution_queue: "idempotency_key_digest IS NULL AND schedule_slot_key IS NULL",
};

/** The rows `where` selects that the collection deletes though it tombstones the rest; how many. */
function deletedAnyway(database: DatabaseSync, name: string, where: Where): number {
  const condition = DELETED_ANYWAY[name];
  if (condition === undefined) return 0;
  const sql = `DELETE FROM ${name} WHERE (${where.sql}) AND ${condition}`;
  return Number(database.prepare(sql).run(...where.values).changes);
}

const payloadsOf = (collection: DataMapCollection): readonly string[] =>
  Object.entries(collection.columns).flatMap(([name, kind]) =>
    kind === DataKind.Payload ? [name] : [],
  );

/** The assignments of an update: a tombstone's own, else every payload column nulled. */
const setOf = (name: string, collection: DataMapCollection): string =>
  collection.erasure === ErasureAction.PayloadTombstone
    ? tombstoneOf(name)
    : payloadsOf(collection)
        .map((column) => `${column} = NULL`)
        .join(", ");

/** Which rows of a collection still hold what its action takes: any, or those not tombstoned or cleared yet. */
function unerasedOf(collection: DataMapCollection): string {
  if (collection.erasure === ErasureAction.Delete) return "TRUE";
  if (collection.erasure === ErasureAction.PayloadTombstone) return "erased IS NOT 1";
  return payloadsOf(collection)
    .map((column) => `${column} IS NOT NULL`)
    .join(" OR ");
}

/** Whether `where` selects a row the collection's action still changes: an erasure asked again changes none, and owes no rewrite. */
const holdsUnerased = (
  database: DatabaseSync,
  name: string,
  collection: DataMapCollection,
  where: Where,
): boolean =>
  database
    .prepare(
      `SELECT 1 AS found FROM ${name} WHERE (${where.sql}) AND (${unerasedOf(collection)}) LIMIT 1`,
    )
    .get(...where.values) !== undefined;

/** Applies one collection's action to the rows `where` selects; the number of rows it touched. */
function applied(
  database: DatabaseSync,
  name: string,
  collection: DataMapCollection,
  where: Where,
): number {
  const sql =
    collection.erasure === ErasureAction.Delete
      ? `DELETE FROM ${name} WHERE ${where.sql}`
      : `UPDATE ${name} SET ${setOf(name, collection)} WHERE ${where.sql}`;
  return Number(database.prepare(sql).run(...where.values).changes);
}

/** The collection's action on every row the scope reaches: the rows deleted though the rest are tombstoned, the others, and whether any changed. */
export function actedOn(
  database: DatabaseSync,
  name: string,
  collection: DataMapCollection,
  wheres: readonly Where[],
): { readonly gone: number; readonly count: number; readonly isChanged: boolean } {
  const isChanged = wheres.some((where) => holdsUnerased(database, name, collection, where));
  const gone = wheres.reduce((sum, where) => sum + deletedAnyway(database, name, where), 0);
  const count = wheres.reduce((sum, where) => sum + applied(database, name, collection, where), 0);
  return { gone, count, isChanged };
}
