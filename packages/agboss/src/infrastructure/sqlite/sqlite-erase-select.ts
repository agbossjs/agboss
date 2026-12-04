import type { DatabaseSync } from "node:sqlite";
import { DataKey, type DataMap, type DataMapCollection } from "../data-map.js";
import { ErasureKind, type ErasureScope } from "../execution-erasure.js";

/**
 * Which rows of a collection an erasure of a scope selects (#1471, ADR-0037): every key the collection
 * and the scope share, any one of them reaching a row — by its tree's root, by any execution of the tree,
 * by the scope's own key, by a thread of the scope — as a `WHERE` over the file's own fence rows or over
 * the lists the caller gives.
 */

export interface Where {
  readonly sql: string;
  readonly values: readonly string[];
}

/**
 * The trees, threads and executions of the scope when the file has no fence rows of its own to select them
 * through (the in-memory record store): given by the caller.
 */
export interface ScopeKeys {
  readonly roots: readonly string[];
  readonly threads: readonly string[];
  /** Every execution id of the trees: the roots and their children, recursion levels and attempts. */
  readonly executions: readonly string[];
}

/** A set of ids as a subquery with its values. */
export interface IdSet {
  readonly sql: string;
  readonly values: readonly string[];
}

const jsonList = (list: readonly string[]): IdSet => ({
  sql: "SELECT value FROM json_each(?)",
  values: [JSON.stringify(list)],
});

/** The scope's owner or thread key, and the column the fence rows carry it in. */
const scopeKeyOf = (
  scope: Exclude<ErasureScope, { kind: ErasureKind.Tenant }>,
): { readonly own: DataKey; readonly key: string; readonly column: string } =>
  scope.kind === ErasureKind.Owner
    ? { own: DataKey.Owner, key: scope.ownerId, column: "owner_id" }
    : { own: DataKey.Thread, key: scope.threadId, column: "thread_id" };

/** What a selection reads: the scope, the tree sets (subqueries on the fence rows, or the given lists) and the threads the records say an owner holds. */
export interface Selection {
  readonly scope: Exclude<ErasureScope, { kind: ErasureKind.Tenant }>;
  readonly roots: IdSet;
  readonly threads: IdSet;
  readonly executions: IdSet;
}

/** The threads a thread-owner collection of the map ties to the owner (`thread_owners`), read once before anything is deleted. */
function ownedThreads(
  database: DatabaseSync,
  map: DataMap,
  scope: Exclude<ErasureScope, { kind: ErasureKind.Tenant }>,
): readonly string[] {
  if (scope.kind !== ErasureKind.Owner) return [];
  const found: string[] = [];
  for (const [name, collection] of Object.entries(map.collections)) {
    const { keys } = collection;
    const tenant = keys[DataKey.Tenant];
    const owner = keys[DataKey.Owner];
    const thread = keys[DataKey.Thread];
    if (tenant === undefined || owner === undefined || thread === undefined) continue;
    for (const row of database
      .prepare(`SELECT ${thread} AS thread FROM ${name} WHERE ${tenant} = ? AND ${owner} = ?`)
      .all(scope.tenantId, scope.ownerId))
      if (typeof row.thread === "string") found.push(row.thread);
  }
  return found;
}

/** The sets a selection reads: from the fence rows of the same file, or from the lists the caller gives. */
export function selectionOf(
  database: DatabaseSync,
  map: DataMap,
  scope: Exclude<ErasureScope, { kind: ErasureKind.Tenant }>,
  lists?: ScopeKeys,
): Selection {
  const { key, column } = scopeKeyOf(scope);
  const owned = ownedThreads(database, map, scope);
  if (lists !== undefined)
    return {
      scope,
      roots: jsonList(lists.roots),
      threads: jsonList(scope.kind === ErasureKind.Owner ? owned : [...lists.threads]),
      executions: jsonList(lists.executions),
    };
  const roots: IdSet = {
    sql: `SELECT root_execution_id FROM agboss_tree_fences WHERE tenant_id = ? AND ${column} = ?`,
    values: [scope.tenantId, key],
  };
  const known = jsonList(owned);
  return {
    scope,
    roots,
    // an owner's threads are the ones the records say it owns: a thread id a claim wrote on a fence row proves nothing
    threads:
      scope.kind === ErasureKind.Owner
        ? known
        : {
            sql: `SELECT thread_id FROM agboss_tree_fences WHERE tenant_id = ? AND ${column} = ? AND thread_id IS NOT NULL`,
            values: [scope.tenantId, key],
          },
    executions: {
      sql: `SELECT execution_id FROM execution_ids WHERE tenant_id = ? AND root_execution_id IN (${roots.sql})`,
      values: [scope.tenantId, ...roots.values],
    },
  };
}

/**
 * `collection` below a tenant: every way its keys reach the scope, any of them selecting the row — by its
 * tree's root, by any execution of the tree, by the scope's own key, by a thread of the scope.
 */
function belowTenant(
  collection: DataMapCollection,
  selection: Selection,
  tenant: string,
): readonly Where[] | undefined {
  const { scope } = selection;
  const { own, key } = scopeKeyOf(scope);
  const { keys } = collection;
  const alternatives: Where[] = [];
  const within = (column: string, set: IdSet): void => {
    alternatives.push({ sql: `${column} IN (${set.sql})`, values: set.values });
  };
  const root = keys[DataKey.Root];
  if (root !== undefined) within(root, selection.roots);
  const execution = keys[DataKey.Execution];
  if (execution !== undefined) within(execution, selection.executions);
  const direct = keys[own];
  if (direct !== undefined) alternatives.push({ sql: `${direct} = ?`, values: [key] });
  const thread = keys[DataKey.Thread];
  // a collection that carries the owner is selected by it (and by root and execution), never by a thread id another claim named
  const byThread = !(scope.kind === ErasureKind.Owner && keys[DataKey.Owner] !== undefined);
  if (thread !== undefined && own !== DataKey.Thread && byThread) within(thread, selection.threads);
  if (alternatives.length === 0) return undefined;
  return [
    {
      sql: `${tenant} = ? AND (${alternatives.map((one) => one.sql).join(" OR ")})`,
      values: [scope.tenantId, ...alternatives.flatMap((one) => one.values)],
    },
  ];
}

/** The rows of `collection` the scope selects, by every key both have; none when it has none. */
export function whereOf(
  collection: DataMapCollection,
  scope: ErasureScope,
  selection: Selection | undefined,
): readonly Where[] | undefined {
  const tenant = collection.keys[DataKey.Tenant];
  if (tenant === undefined) return undefined;
  if (scope.kind === ErasureKind.Tenant || selection === undefined)
    return [{ sql: `${tenant} = ?`, values: [scope.tenantId] }];
  return belowTenant(collection, selection, tenant);
}

/** Collections with no key of their own, selected through the parent row they hang on: [column, parent, parent column]. */
export const CHILDREN: Readonly<Record<string, readonly [string, string, string]>> = {
  pause_assignees: ["seq", "pauses", "seq"],
  scores: ["tern_id", "terns", "id"],
};

/** The rows of a child collection: those of the parent rows the scope selects. */
export function childWhereOf(
  name: string,
  map: DataMap,
  scope: ErasureScope,
  selection: Selection | undefined,
): readonly Where[] | undefined {
  const link = CHILDREN[name];
  const parent = link === undefined ? undefined : map.collections[link[1]];
  const wheres = parent === undefined ? undefined : whereOf(parent, scope, selection);
  return link === undefined
    ? undefined
    : wheres?.map((where) => ({
        sql: `${link[0]} IN (SELECT ${link[2]} FROM ${link[1]} WHERE ${where.sql})`,
        values: where.values,
      }));
}
