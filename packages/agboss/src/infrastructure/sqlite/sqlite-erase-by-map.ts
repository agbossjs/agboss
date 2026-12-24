import { oweRewrite } from "./sqlite-rewrite.js";
import type { DatabaseSync } from "node:sqlite";
import {
  DataKey,
  DataKind,
  ErasureAction,
  type DataMap,
  type DataMapCollection,
} from "../data-map.js";
import type { ProbedTree } from "../tree-data-probe.js";
import {
  ErasureKind,
  type ErasureScope,
  type ErasureTarget,
  type StoreErasure,
} from "../execution-erasure.js";
import {
  CHILDREN,
  childWhereOf,
  selectionOf,
  whereOf,
  type ScopeKeys,
  type Selection,
  type Where,
} from "./sqlite-erase-select.js";

export type { ScopeKeys } from "./sqlite-erase-select.js";

/**
 * A SQLite store's erasure (#1471, ADR-0037), driven by its own data map: each collection is
 * selected by the finest key the scope reaches and treated as its `ErasureAction` says — rows deleted,
 * payload columns nulled (and `erased` set) for a tombstone, free-text columns nulled for a clear.
 * The trees and threads of an owner or a thread are the keys of the tree-fence rows, which an
 * erasure keeps: a crashed erasure finds the same rows again. Runs in the caller's transaction.
 */

/**
 * What a payload tombstone sets (#1471): the key, the mark and the row stay, every payload goes and `erased`
 * is raised, so a replay of the key is refused (`EffectErasedError`) before anything is compared. An
 * outbound call's record is one JSON object whose other fields (its status, attempt and owner) are what its
 * readers and the double-charge protection need: its request, result, failure text and who settled it and why are cleared in it;
 * one that is no JSON goes whole, for nobody can say what it holds (it was unreadable before).
 */
const TOMBSTONES: Readonly<Record<string, string>> = {
  fenced_effect_results: "result = NULL, erased = 1",
  fenced_effect_business_results: "result = NULL, facts = NULL, erased = 1",
  // a root still queued or running when its scope is erased ends here (no claim takes it, no worker's end reaches it) so it
  // never counts as waiting or running, and its ended row is cleaned up with its key's time
  root_execution_queue: `payload = NULL, erased = 1,
    ended_at = CASE WHEN status IN ('queued', 'running') THEN COALESCE(ended_at, queued_at) ELSE ended_at END,
    status = CASE WHEN status IN ('queued', 'running') THEN 'cancelled' ELSE status END`,
  outbound_calls: `erased = 1, record = CASE WHEN NOT json_valid(record) THEN '{}' WHEN json_type(record, '$.failure') IS NULL
    THEN json_set(json_remove(record, '$.result', '$.settlement.actor', '$.settlement.reason'), '$.request', '')
    ELSE json_set(json_remove(record, '$.result', '$.settlement.actor', '$.settlement.reason'), '$.request', '', '$.failure.message', '') END`,
};

/** The assignments that make a tombstone of a row of `name`. */
export const tombstoneOf = (name: string): string => TOMBSTONES[name] ?? "erased = 1";

/**
 * The rows of a tombstoned collection that are deleted all the same (#1614): a queued root with no business key has nothing a
 * replay would be refused by, so it goes outright; one with a key is tombstoned.
 */
const DELETED_ANYWAY: Readonly<Record<string, string>> = {
  root_execution_queue: "idempotency_key_digest IS NULL",
};

/** The rows `where` selects that the collection deletes though it tombstones the rest; how many. */
function deletedAnyway(database: DatabaseSync, name: string, where: Where): number {
  const condition = DELETED_ANYWAY[name];
  if (condition === undefined) return 0;
  const sql = `DELETE FROM ${name} WHERE (${where.sql}) AND ${condition}`;
  return Number(database.prepare(sql).run(...where.values).changes);
}

/**
 * Collections of a tenant that an owner's or a thread's erasure leaves alone without saying it cannot select them: the actor
 * index goes with the rows it indexes (its `AFTER DELETE` triggers), the rewrites keep protecting an anonymised actor.
 */
const TENANT_WIDE: ReadonlySet<string> = new Set(["agboss_actor_index", "agboss_actor_rewrites"]);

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

/**
 * Every way the scope reaches the collection: by the keys it has, and — below a tenant — through the parent row it hangs
 * on (a message of an erased task, a notice of an erased pause), whichever the owner of the child is. None: it cannot.
 */
function whereAll(
  name: string,
  map: DataMap,
  collection: DataMapCollection,
  scope: ErasureScope,
  selection: Selection | undefined,
): readonly Where[] | undefined {
  const direct = whereOf(collection, scope, selection);
  const viaParent = childWhereOf(name, map, scope, selection);
  return direct === undefined && viaParent === undefined
    ? undefined
    : [...(direct ?? []), ...(viaParent ?? [])];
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
  const selection =
    scope.kind === ErasureKind.Tenant ? undefined : selectionOf(database, map, scope, lists);
  const ordered = Object.entries(map.collections).sort(([a], [b]) => rank(a) - rank(b));
  for (const [name, collection] of ordered) {
    if (collection.erasure === ErasureAction.Keep) continue;
    if (TENANT_WIDE.has(name) && scope.kind !== ErasureKind.Tenant) continue;
    const wheres = whereAll(name, map, collection, scope, selection);
    if (wheres === undefined) {
      notSelected.push(name);
      continue;
    }
    const gone = wheres.reduce((sum, where) => sum + deletedAnyway(database, name, where), 0);
    if (gone > 0) erased[name] = gone;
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
  // also when no row was left to erase: one that a sweep deleted before may have left a copy
  oweRewrite(database);
  return { erased, tombstoned, cleared, notSelected };
}

/**
 * A store's `eraseData` on its connection: the map's actions for the target's scope, in one transaction, served by
 * the connection like every operation of the file — another process's lock is waited for asynchronously and the
 * erasure then runs once, or `StoreError.LockTimeout` (never `database is locked`).
 */
export const erasedOnSqlite = (
  connection: {
    readonly database: DatabaseSync;
    transaction<T>(work: () => T): T;
    serve<T>(work: () => T): Promise<Awaited<T>>;
  },
  map: DataMap,
  target: ErasureTarget,
): Promise<StoreErasure> =>
  connection.serve(() =>
    connection.transaction(() => erasedByMap(connection.database, map, target.scope)),
  );

/** A store's `eraseData`, over the connection it is given when asked. */
export const erasingOn =
  (connection: () => Parameters<typeof erasedOnSqlite>[0], map: DataMap) =>
  (target: ErasureTarget): Promise<StoreErasure> =>
    erasedOnSqlite(connection(), map, target);

/**
 * The tree-data probe of a SQLite store (#1689), derived from its data map: for each collection an erasure acts on, a row of
 * the tree's tenant whose `Root` column is the root, whose `Execution` column is one of the tree's executions, or (asked with
 * a thread) whose `Thread` column is the thread. A collection without a tenant key cannot be selected by an erasure of a
 * tree's owner or thread, so it is never the tree's data; a table the file does not have holds no row.
 */

/** The alternatives of `collection` that reach the tree, as SQL with its values; none when its keys reach no tree. */
function reachOf(
  collection: DataMapCollection,
  tree: ProbedTree,
): { readonly sql: string; readonly values: readonly string[] } | undefined {
  const { keys } = collection;
  const tenant = keys[DataKey.Tenant];
  if (tenant === undefined || collection.erasure === ErasureAction.Keep) return undefined;
  const alternatives: { sql: string; values: string[] }[] = [];
  const root = keys[DataKey.Root];
  if (root !== undefined) alternatives.push({ sql: `${root} = ?`, values: [tree.rootExecutionId] });
  const execution = keys[DataKey.Execution];
  if (execution !== undefined)
    alternatives.push({
      sql: `${execution} IN (SELECT value FROM json_each(?))`,
      values: [JSON.stringify([tree.rootExecutionId, ...tree.executionIds])],
    });
  const thread = keys[DataKey.Thread];
  if (thread !== undefined && tree.threadId !== undefined)
    alternatives.push({ sql: `${thread} = ?`, values: [tree.threadId] });
  if (alternatives.length === 0) return undefined;
  return {
    sql: `${tenant} = ? AND (${alternatives.map((one) => one.sql).join(" OR ")})`,
    values: [tree.tenantId, ...alternatives.flatMap((one) => one.values)],
  };
}

const hasTable = (database: DatabaseSync, name: string): boolean =>
  database
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) !== undefined;

/** Whether `database` holds a row of `map`'s collections that is data of the tree (or of the thread asked). */
export function sqliteHoldsDataOf(database: DatabaseSync, map: DataMap, tree: ProbedTree): boolean {
  for (const [name, collection] of Object.entries(map.collections)) {
    const reach = reachOf(collection, tree);
    if (reach === undefined || !hasTable(database, name)) continue;
    const found = database
      .prepare(`SELECT 1 AS found FROM ${name} WHERE ${reach.sql} LIMIT 1`)
      .get(...reach.values);
    if (found !== undefined) return true;
  }
  return false;
}

/** A store's `holdsDataOf` on its connection: one read, served by the connection like every operation of the file. */
export const probingOn =
  (
    connection: () => {
      readonly database: DatabaseSync;
      serve<T>(work: () => T): Promise<Awaited<T>>;
    },
    map: DataMap,
  ) =>
  (tree: ProbedTree): Promise<boolean> => {
    const opened = connection();
    return opened.serve(() => sqliteHoldsDataOf(opened.database, map, tree));
  };
