import { actedOn } from "./sqlite-erase-actions.js";
import { oweRewrite } from "./sqlite-rewrite.js";
import { IS_EMPTIED_MARKED_CALL } from "./sqlite-undo-columns.js";
import type { DatabaseSync } from "node:sqlite";
import { DataKey, ErasureAction, type DataMap, type DataMapCollection } from "../data-map.js";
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
 * Collections of a tenant that an owner's or a thread's erasure leaves alone without saying it cannot select them: the actor
 * index goes with the rows it indexes (its `AFTER DELETE` triggers), the rewrites keep protecting an anonymised actor.
 */
const TENANT_WIDE: ReadonlySet<string> = new Set(["agboss_actor_index", "agboss_actor_rewrites"]);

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

type Counts = Record<"erased" | "tombstoned" | "cleared", Record<string, number>>;

/** Where the rows of a collection are counted, by its action. */
function countsOf({ erasure }: DataMapCollection, counts: Counts): Record<string, number> {
  if (erasure === ErasureAction.Delete) return counts.erased;
  return erasure === ErasureAction.PayloadTombstone ? counts.tombstoned : counts.cleared;
}

/** Executes the map's actions for the scope on `database`. */
export function erasedByMap(
  database: DatabaseSync,
  map: DataMap,
  scope: ErasureScope,
  lists?: ScopeKeys,
): StoreErasure {
  const counts: Counts = { erased: {}, tombstoned: {}, cleared: {} };
  const notSelected: string[] = [];
  const changed: string[] = [];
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
    const { gone, count, isChanged } = actedOn(database, name, collection, wheres);
    if (isChanged) changed.push(name);
    if (gone > 0) counts.erased[name] = gone;
    countsOf(collection, counts)[name] = count;
  }
  // rows that a sweep deleted before may have left a copy too: the request itself asks for that rewrite (`scrubStorage`)
  if (changed.length > 0) oweRewrite(database);
  return { ...counts, notSelected };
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

export const hasTable = (database: DatabaseSync, name: string): boolean =>
  database
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) !== undefined;

/** Rows that stay only to remember an undo mark hold no data left behind by an erasure (#1621). */
const NOT_EMPTIED: Readonly<Record<string, string>> = {
  outbound_calls: `NOT ${IS_EMPTIED_MARKED_CALL}`,
};

/** Whether `database` holds a row of `map`'s collections that is data of the tree (or of the thread asked). */
export function sqliteHoldsDataOf(database: DatabaseSync, map: DataMap, tree: ProbedTree): boolean {
  for (const [name, collection] of Object.entries(map.collections)) {
    const reach = reachOf(collection, tree);
    if (reach === undefined || !hasTable(database, name)) continue;
    const kept = NOT_EMPTIED[name];
    const condition = kept === undefined ? reach.sql : `(${reach.sql}) AND ${kept}`;
    const found = database
      .prepare(`SELECT 1 AS found FROM ${name} WHERE ${condition} LIMIT 1`)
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
