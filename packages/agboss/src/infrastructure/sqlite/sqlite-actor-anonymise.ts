import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { anonymisingMap } from "../../core/actors/actor-guard.js";
import { ActorKeyMismatchError } from "../../core/erasure-errors.js";
import type { ActorKeyring } from "../actor-keys.js";
import { actorIdsOf, rewrittenActors } from "../../core/actors/actor-shapes.js";
import type {
  ActorAnonymisation,
  ActorOpenPause,
  ActorRewriteRecord,
} from "../execution-erasure.js";
import {
  ACTOR_REWRITES_TABLE,
  NOTICES_ACTORS,
  type ActorTable,
} from "../../core/actors/actor-tables.js";
import { actorsOf } from "../../core/actors/sqlite-actors.js";

/** The anonymisation of one actor in the tables of a SQLite file (#1471): the rows its index names, rewritten in batches. */

type KeyValue = string | number;

/** A key's values as statement parameters: an integer is a BigInt, so `json_array` writes `5`, never `5.0`. */
const bound = (key: readonly KeyValue[]): SQLInputValue[] =>
  key.map((value) => (typeof value === "number" ? BigInt(value) : value));

/** What an anonymisation of one actor is asked to replace, in the tables of one file. */
export interface ActorRequest {
  readonly tenantId: string;
  readonly actorId: string;
  readonly pseudonym: string;
  readonly anonymiseOrgId: boolean;
  readonly keyring: ActorKeyring;
}

const BATCH = 200;

/** The `WHERE` of one row of a table, over its tenant and key. */
const whereOfRow = (table: ActorTable): string =>
  ["tenant_id", ...table.keys].map((column) => `${column} = ?`).join(" AND ");

/**
 * Rewrites the actor in the rows of one table the index names, `BATCH` rows to a transaction of the caller's: a row
 * is read, its JSON columns mapped by their shapes, written back and re-indexed with the ids it names now. Returns
 * the rows of this call; call again until it returns 0 — the index shrinks with each row done. A mailbox's
 * recipient is rewritten with its notices.
 */
export function anonymisedBatch(
  database: DatabaseSync,
  table: ActorTable,
  request: ActorRequest,
  from: { readonly id?: string; readonly offset?: number } = {},
): number {
  const actors = actorsOf(database);
  const { tenantId, actorId } = request;
  const map = anonymisingMap(request.keyring, tenantId, { id: actorId, ...request });
  const refs = actors.refsOf(table, tenantId, from.id ?? actorId, {
    limit: BATCH,
    offset: from.offset,
  });
  for (const key of refs) {
    const rows = database
      .prepare(`SELECT * FROM ${table.store} WHERE ${whereOfRow(table)}`)
      .all(tenantId, ...bound(key));
    const ids: string[] = [];
    for (const row of rows) ids.push(...rewrittenRow(database, table, row, map));
    actors.index(table, tenantId, key, ids);
  }
  return refs.length;
}

/** One row rewritten in place; the ids it names afterwards. */
function rewrittenRow(
  database: DatabaseSync,
  table: ActorTable,
  row: Record<string, unknown>,
  map: ReturnType<typeof anonymisingMap>,
): readonly string[] {
  const ids: string[] = [];
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const column of table.columns) {
    const text = row[column.name];
    if (typeof text !== "string") continue;
    const next = rewrittenActors(column.shape, JSON.parse(text) as unknown, map);
    const nextText = JSON.stringify(next);
    ids.push(...actorIdsOf(column.shape, next));
    if (nextText !== text) {
      sets.push(`${column.name} = ?`);
      values.push(nextText);
    }
  }
  if (sets.length === 0) return ids;
  // a mailbox is one row of the pause's `pause_notices` rows: the one whose notices were read
  const keyed = table === NOTICES_ACTORS ? [...table.keys, "recipient"] : table.keys;
  const where = ["tenant_id", ...keyed].map((column) => `${column} = ?`).join(" AND ");
  const keyValues = ["tenant_id", ...keyed].map((name) => row[name] as SQLInputValue);
  const { changes } = database
    .prepare(`UPDATE ${table.store} SET ${sets.join(", ")} WHERE ${where}`)
    .run(...values, ...keyValues);
  if (Number(changes) !== 1)
    throw new Error(`the ${table.store} row of an anonymised actor could not be written`);
  return ids;
}

/**
 * Records an actor's rewrite under every key the writer holds; a pseudonym once given is kept, the organisation's flag
 * only ever rises, and the key checks are the writer's latest.
 */
export function recordedRewrite(
  database: DatabaseSync,
  tenantId: string,
  rewrites: readonly ActorRewriteRecord[],
): void {
  const statement = database.prepare(
    `INSERT INTO ${ACTOR_REWRITES_TABLE} (tenant_id, lookup_hash, pseudonym, anonymise_org_id, key_checks)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (tenant_id, lookup_hash) DO UPDATE SET
       anonymise_org_id = MAX(anonymise_org_id, excluded.anonymise_org_id),
       key_checks = excluded.key_checks`,
  );
  for (const rewrite of rewrites)
    statement.run(
      tenantId,
      rewrite.lookupHash,
      rewrite.pseudonym,
      rewrite.anonymiseOrgId ? 1 : 0,
      JSON.stringify(rewrite.keyChecks),
    );
}

/**
 * Refuses (fail closed) a rewrite of a tenant that has one this key ring cannot read: an actor request opened under a
 * key that none of the instance's keys matches would mint a second pseudonym for an actor already anonymised.
 */
export function assertReadable(
  database: DatabaseSync,
  tenantId: string,
  keyChecks: readonly string[],
): void {
  if (actorsOf(database).rewrites.hasUnreadable(tenantId, keyChecks))
    throw new ActorKeyMismatchError();
}

/** What a store's actor operations run on: its connection, or a Turn store's own database with a `serve` of its own. */
export interface ActorConnection {
  readonly database: DatabaseSync;
  transaction<T>(work: () => T): T;
  /** Runs a group of statements as one operation of the file, queued behind any open transaction. */
  serve<T>(work: () => T): Promise<T>;
}

/** The raw id, drained; then — when the organisation is asked for — the pseudonym, once through (the raw id may be gone already). */
const passesOf = (request: ActorRequest): readonly { id: string; drain: boolean }[] => [
  { id: request.actorId, drain: true },
  ...(request.anonymiseOrgId ? [{ id: request.pseudonym, drain: false }] : []),
];

/** Whether a pass has no rows left: a drained one found none, a single one found less than a page. */
const isPassOver = (pass: { drain: boolean }, done: number): boolean =>
  done === 0 || (!pass.drain && done < BATCH);

/**
 * A store's `anonymiseActor` on its connection: the rewrite recorded, then each table in batches of one transaction
 * each, the event loop and the file free between batches — so a big anonymisation never holds the file for its length.
 */
export async function anonymisedOnSqlite(
  connection: ActorConnection,
  tables: readonly ActorTable[],
  request: ActorAnonymisation,
): Promise<Readonly<Record<string, number>>> {
  const counts: Record<string, number> = {};
  await connection.serve(() => {
    connection.transaction(() => {
      recordedRewrite(
        connection.database,
        request.tenantId,
        request.keyring.rewritesOf(request.tenantId, request.actorId, request.rewrite),
      );
    });
  });
  const given: ActorRequest = {
    tenantId: request.tenantId,
    actorId: request.actorId,
    pseudonym: request.rewrite.pseudonym,
    anonymiseOrgId: request.rewrite.anonymiseOrgId,
    keyring: request.keyring,
  };
  for (const table of tables) {
    counts[table.store] = 0;
    // the raw id until nothing names it; then, when the organisation is asked for, the pseudonym once through
    for (const pass of passesOf(given))
      for (let offset = 0; ; offset += pass.drain ? 0 : BATCH) {
        const done = await connection.serve(() =>
          connection.transaction(() =>
            anonymisedBatch(connection.database, table, given, { id: pass.id, offset }),
          ),
        );
        if (pass.drain) counts[table.store] = (counts[table.store] ?? 0) + done;
        if (isPassOver(pass, done)) break;
      }
  }
  return counts;
}

/** The open pauses assigned to the actor (the `pause_assignees` rows keep them by assignee): whether it is the one assignee. */
export function openPausesAssignedTo(
  database: DatabaseSync,
  tenantId: string,
  actorId: string,
): readonly ActorOpenPause[] {
  return database
    .prepare(
      `SELECT p.pause_id AS pause_id,
         (SELECT COUNT(*) FROM pause_assignees o WHERE o.seq = p.seq) AS assignees
       FROM pause_assignees a JOIN pauses p ON p.seq = a.seq
       WHERE a.assignee = ? AND p.tenant_id = ? AND p.status = 'pending' ORDER BY p.seq`,
    )
    .all(actorId, tenantId)
    .map((row) => ({ pauseId: String(row.pause_id), isSoleAssignee: Number(row.assignees) === 1 }));
}
