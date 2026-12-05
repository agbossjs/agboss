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
  /** The threads an owner's records say it holds; none for a thread's scope, which reaches its own rows by its key. */
  readonly threads: IdSet | undefined;
  /**
   * The threads an owner provably holds — those its records own and those its trees were started in: what a row of no owner
   * (a null or empty owner column) in such a thread is the owner's by. None for a thread's scope.
   */
  readonly provenThreads: IdSet | undefined;
  readonly executions: IdSet;
}

/** The threads a thread-owner collection of the map ties to the owner (`thread_owners`), read once before anything is deleted. */
function ownedThreads(
  database: DatabaseSync,
  map: DataMap,
  tenantId: string,
  ownerId: string,
): readonly string[] {
  return Object.entries(map.collections)
    .filter(([, { keys }]) =>
      [DataKey.Tenant, DataKey.Owner, DataKey.Thread].every((key) => keys[key] !== undefined),
    )
    .flatMap(([name, { keys }]) => {
      const tenant = String(keys[DataKey.Tenant]);
      const owner = String(keys[DataKey.Owner]);
      const thread = String(keys[DataKey.Thread]);
      return database
        .prepare(
          `SELECT ${thread} AS thread FROM ${name} WHERE ${tenant} = ? AND ${owner} = ? AND ${thread} IS NOT NULL`,
        )
        .all(tenantId, ownerId)
        .map((row) => String(row.thread));
    });
}

/** The sets a selection reads: from the fence rows of the same file, or from the lists the caller gives. */
export function selectionOf(
  database: DatabaseSync,
  map: DataMap,
  scope: Exclude<ErasureScope, { kind: ErasureKind.Tenant }>,
  lists?: ScopeKeys,
): Selection {
  const { key, column } = scopeKeyOf(scope);
  // the threads an owner holds are the ones the records say it owns: a thread id a claim wrote on a fence row proves nothing
  const owned =
    scope.kind === ErasureKind.Owner
      ? jsonList(ownedThreads(database, map, scope.tenantId, scope.ownerId))
      : undefined;
  const proven = (fence: IdSet): IdSet | undefined =>
    owned === undefined
      ? undefined
      : { sql: `${owned.sql} UNION ${fence.sql}`, values: [...owned.values, ...fence.values] };
  if (lists !== undefined)
    return {
      scope,
      roots: jsonList(lists.roots),
      threads: owned,
      provenThreads: proven(jsonList(lists.threads)),
      executions: jsonList(lists.executions),
    };
  const roots: IdSet = {
    sql: `SELECT root_execution_id FROM agboss_tree_fences WHERE tenant_id = ? AND ${column} = ?`,
    values: [scope.tenantId, key],
  };
  return {
    scope,
    roots,
    threads: owned,
    provenThreads: proven({
      sql: `SELECT thread_id FROM agboss_tree_fences WHERE tenant_id = ? AND ${column} = ? AND thread_id IS NOT NULL`,
      values: [scope.tenantId, key],
    }),
    executions: {
      sql: `SELECT execution_id FROM execution_ids WHERE tenant_id = ? AND root_execution_id IN (${roots.sql})`,
      values: [scope.tenantId, ...roots.values],
    },
  };
}

/**
 * What a thread column of `collection` adds: a collection that carries the owner is selected by it (and by root and
 * execution), never by a thread id another claim named; a thread's scope reaches its own rows through `direct` already,
 * and has no set of threads; a row of a collection that names an owner is the scope's when it names none and lies in a
 * thread the owner provably holds, and a row another owner names is never taken through a thread.
 */
function throughThreads(keys: DataMapCollection["keys"], selection: Selection): readonly Where[] {
  const thread = keys[DataKey.Thread];
  if (thread === undefined) return [];
  const ownerColumn = keys[DataKey.Owner];
  if (ownerColumn === undefined)
    return selection.threads === undefined
      ? []
      : [{ sql: `${thread} IN (${selection.threads.sql})`, values: selection.threads.values }];
  if (selection.provenThreads === undefined) return [];
  return [
    {
      sql: `(${thread} IN (${selection.provenThreads.sql}) AND (${ownerColumn} IS NULL OR ${ownerColumn} = ''))`,
      values: selection.provenThreads.values,
    },
  ];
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
  alternatives.push(...throughThreads(keys, selection));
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
  if (selection === undefined) return [{ sql: `${tenant} = ?`, values: [scope.tenantId] }];
  return belowTenant(collection, selection, tenant);
}

/** How a collection hangs on a parent row: its columns, the parent collection and the parent's columns they equal, in the same order. */
interface ChildLink {
  readonly columns: readonly string[];
  readonly parent: string;
  readonly parentColumns: readonly string[];
}

/**
 * Collections the scope's keys cannot select (or not all the ways), selected through the parent row they hang on. A link
 * by a composite key names every column of it — never one of them alone: a pause id is unique within a tenant, not across.
 */
export const CHILDREN: Readonly<Record<string, ChildLink>> = {
  pause_assignees: { columns: ["seq"], parent: "pauses", parentColumns: ["seq"] },
  pause_notices: {
    columns: ["tenant_id", "pause_id"],
    parent: "pauses",
    parentColumns: ["tenant_id", "pause_id"],
  },
  a2a_messages: {
    columns: ["tenant_id", "task_id"],
    parent: "a2a_tasks",
    parentColumns: ["tenant_id", "task_id"],
  },
};

/** The rows of a child collection: those of the parent rows the scope selects. */
export function childWhereOf(
  name: string,
  map: DataMap,
  scope: ErasureScope,
  selection: Selection | undefined,
): readonly Where[] | undefined {
  const link = CHILDREN[name];
  if (link === undefined) return undefined;
  const parent = map.collections[link.parent];
  if (parent === undefined) return undefined;
  return whereOf(parent, scope, selection)?.map((where) => ({
    sql: `(${link.columns.join(", ")}) IN (SELECT ${link.parentColumns.join(", ")} FROM ${link.parent} WHERE ${where.sql})`,
    values: where.values,
  }));
}
