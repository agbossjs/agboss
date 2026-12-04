import type { DatabaseSync } from "node:sqlite";
import {
  DataKey,
  DataKind,
  ErasureAction,
  type DataMap,
  type DataMapCollection,
} from "../data-map.js";
import {
  ErasureKind,
  type ErasureScope,
  type ErasureTarget,
  type StoreErasure,
} from "../execution-erasure.js";

/**
 * A SQLite store's erasure (#1471, ADR-0037), driven by its own data map: each collection is
 * selected by the finest key the scope reaches and treated as its `ErasureAction` says — rows deleted,
 * payload columns nulled (and `erased` set) for a tombstone, free-text columns nulled for a clear.
 * The trees and threads of an owner or a thread are the keys of the tree-fence rows, which an
 * erasure keeps: a crashed erasure finds the same rows again. Runs in the caller's transaction.
 */

const TREES = (column: string): string =>
  `SELECT root_execution_id FROM agboss_tree_fences WHERE tenant_id = ? AND ${column} = ?`;
const THREADS = (column: string): string =>
  `SELECT thread_id FROM agboss_tree_fences WHERE tenant_id = ? AND ${column} = ? AND thread_id IS NOT NULL`;

interface Where {
  readonly sql: string;
  readonly values: readonly string[];
}

/**
 * The trees and threads of the scope when the file has no fence rows of its own to select them through
 * (the in-memory record store): given by the caller, a chunk at a time.
 */
export interface ScopeKeys {
  readonly roots: readonly string[];
  readonly threads: readonly string[];
}

const CHUNK = 400;

/** `column IN (…)` over `values`, a statement per chunk. */
function listed(
  base: string,
  baseValues: readonly string[],
  column: string,
  values: readonly string[],
): Where[] {
  const chunks: Where[] = [];
  for (let at = 0; at < Math.max(values.length, 1); at += CHUNK) {
    const part = values.slice(at, at + CHUNK);
    chunks.push({
      sql:
        part.length === 0
          ? "1 = 0"
          : `${base} AND ${column} IN (${part.map(() => "?").join(", ")})`,
      values: part.length === 0 ? [] : [...baseValues, ...part],
    });
  }
  return chunks;
}

/** The scope's owner or thread key, and the column the fence rows carry it in. */
const scopeKeyOf = (
  scope: Exclude<ErasureScope, { kind: ErasureKind.Tenant }>,
): { readonly own: DataKey; readonly key: string; readonly column: string } =>
  scope.kind === ErasureKind.Owner
    ? { own: DataKey.Owner, key: scope.ownerId, column: "owner_id" }
    : { own: DataKey.Thread, key: scope.threadId, column: "thread_id" };

/** `collection` below a tenant: by its tree's root first (a child's checkpoints sit under a thread of their own), then by the scope's own key, then by thread. */
function belowTenant(
  collection: DataMapCollection,
  scope: Exclude<ErasureScope, { kind: ErasureKind.Tenant }>,
  tenant: string,
  lists?: ScopeKeys,
): readonly Where[] | undefined {
  const { own, key, column } = scopeKeyOf(scope);
  const { keys } = collection;
  const base = `${tenant} = ?`;
  const through = (selected: string, trees: string, given: readonly string[] | undefined) =>
    lists === undefined || given === undefined
      ? [
          {
            sql: `${base} AND ${selected} IN (${trees})`,
            values: [scope.tenantId, scope.tenantId, key],
          },
        ]
      : listed(base, [scope.tenantId], selected, given);
  const execution = keys[DataKey.Execution];
  if (execution !== undefined) return through(execution, TREES(column), lists?.roots);
  const direct = keys[own];
  if (direct !== undefined)
    return [{ sql: `${base} AND ${direct} = ?`, values: [scope.tenantId, key] }];
  const thread = keys[DataKey.Thread];
  return thread === undefined ? undefined : through(thread, THREADS(column), lists?.threads);
}

/** The rows of `collection` the scope selects, by the finest key both have; none when it has none. */
function whereOf(
  collection: DataMapCollection,
  scope: ErasureScope,
  lists?: ScopeKeys,
): readonly Where[] | undefined {
  const tenant = collection.keys[DataKey.Tenant];
  if (tenant === undefined) return undefined;
  if (scope.kind === ErasureKind.Tenant)
    return [{ sql: `${tenant} = ?`, values: [scope.tenantId] }];
  return belowTenant(collection, scope, tenant, lists);
}

/** Collections with no key of their own, selected through the parent row they hang on: [column, parent, parent column]. */
const CHILDREN: Readonly<Record<string, readonly [string, string, string]>> = {
  pause_assignees: ["seq", "pauses", "seq"],
  scores: ["tern_id", "terns", "id"],
};

/** The rows of a child collection: those of the parent rows the scope selects. */
function childWhereOf(
  name: string,
  map: DataMap,
  scope: ErasureScope,
  lists?: ScopeKeys,
): readonly Where[] | undefined {
  const link = CHILDREN[name];
  const parent = link === undefined ? undefined : map.collections[link[1]];
  const wheres = parent === undefined ? undefined : whereOf(parent, scope, lists);
  return link === undefined
    ? undefined
    : wheres?.map((where) => ({
        sql: `${link[0]} IN (SELECT ${link[2]} FROM ${link[1]} WHERE ${where.sql})`,
        values: where.values,
      }));
}

/**
 * What a payload tombstone sets (#1471): the key, the mark and the row stay, every payload goes and `erased`
 * is raised, so a replay of the key is refused (`EffectErasedError`) before anything is compared. An
 * outbound call's record is one JSON object whose other fields (its status, attempt and owner) are what its
 * readers and the double-charge protection need: its request, result and failure text are cleared in it.
 */
const TOMBSTONES: Readonly<Record<string, string>> = {
  fenced_effect_results: "result = NULL, erased = 1",
  fenced_effect_business_results: "result = NULL, facts = NULL, erased = 1",
  outbound_calls: `erased = 1, record = CASE WHEN json_type(record, '$.failure') IS NULL
    THEN json_set(json_remove(record, '$.result'), '$.request', '')
    ELSE json_set(json_remove(record, '$.result'), '$.request', '', '$.failure.message', '') END`,
};

const payloadsOf = (collection: DataMapCollection): readonly string[] =>
  Object.entries(collection.columns).flatMap(([name, kind]) =>
    kind === DataKind.Payload ? [name] : [],
  );

/** The assignments of an update: a tombstone's own, else every payload column nulled. */
const setOf = (name: string, collection: DataMapCollection): string =>
  collection.erasure === ErasureAction.PayloadTombstone
    ? (TOMBSTONES[name] ?? "erased = 1")
    : payloadsOf(collection)
        .map((column) => `${column} = NULL`)
        .join(", ");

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

/** Executes the map's actions for the scope on `database`. */
export function erasedByMap(
  database: DatabaseSync,
  map: DataMap,
  scope: ErasureScope,
  lists?: ScopeKeys,
): StoreErasure {
  const erased: Record<string, number> = {};
  const tombstoned: Record<string, number> = {};
  const cleared: Record<string, number> = {};
  const notSelected: string[] = [];
  // the rows that hang on others go first (a child before its parent, the turns before their thread)
  const rank = (name: string): number => (name in CHILDREN ? 0 : name === "threads" ? 2 : 1);
  const ordered = Object.entries(map.collections).sort(([a], [b]) => rank(a) - rank(b));
  for (const [name, collection] of ordered) {
    if (collection.erasure === ErasureAction.Keep) continue;
    const wheres = whereOf(collection, scope, lists) ?? childWhereOf(name, map, scope, lists);
    if (wheres === undefined) {
      notSelected.push(name);
      continue;
    }
    const count = wheres.reduce(
      (sum, where) => sum + applied(database, name, collection, where),
      0,
    );
    const into =
      collection.erasure === ErasureAction.Delete
        ? erased
        : collection.erasure === ErasureAction.PayloadTombstone
          ? tombstoned
          : cleared;
    into[name] = count;
  }
  return { erased, tombstoned, cleared, notSelected };
}

/** A store's `eraseData` on its connection: the map's actions for the target's scope, in one transaction. */
export const erasedOnSqlite = (
  connection: { readonly database: DatabaseSync; transaction<T>(work: () => T): T },
  map: DataMap,
  target: ErasureTarget,
): Promise<StoreErasure> =>
  Promise.resolve(
    connection.transaction(() => erasedByMap(connection.database, map, target.scope)),
  );

/** A store's `eraseData`, over the connection it is given when asked. */
export const erasingOn =
  (connection: () => Parameters<typeof erasedOnSqlite>[0], map: DataMap) =>
  (target: ErasureTarget): Promise<StoreErasure> =>
    erasedOnSqlite(connection(), map, target);
