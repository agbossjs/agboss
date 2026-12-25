import type { DatabaseSync } from "node:sqlite";
import {
  ErasureKind,
  type ErasureReach,
  type ErasureTarget,
  type ReachedRun,
  type StoreErasure,
} from "./execution-erasure.js";
import { threadOfStatusKey, type InMemoryDatabase } from "./in-memory-database.js";
import { scopeKeysOf } from "./in-memory-erase.js";
import { erasedByMap, sqliteHoldsDataOf, type ScopeKeys } from "./sqlite/sqlite-erase-by-map.js";
import { EXECUTION_RECORD_DATA_MAP } from "./store-data-maps.js";
import type { TurnStore } from "../turns/index.js";
import { isRowOf, statusHistoryRows } from "./in-memory-tree-probe.js";
import type { ProbedTree } from "./tree-data-probe.js";

/** The erasure of a Turn store's tables (#1471, ADR-0037): the record map's actions on the store's own database. */
export function erasedTurns(
  store: Pick<TurnStore, "onDatabase">,
  target: ErasureTarget,
  lists: ScopeKeys | undefined,
): Promise<StoreErasure> {
  const { onDatabase } = store;
  if (onDatabase === undefined) return Promise.reject(new Error("this Turn store cannot erase"));
  return Promise.resolve(
    onDatabase((database) => erasedByMap(database, EXECUTION_RECORD_DATA_MAP, target.scope, lists)),
  );
}

/** The threads an owner holds in the store's thread-owner table (none for another selector): read before the erasure deletes them. */
export function ownedThreadsOf(
  store: Pick<TurnStore, "onDatabase">,
  scope: ErasureTarget["scope"],
): readonly string[] {
  if (scope.kind !== ErasureKind.Owner || store.onDatabase === undefined) return [];
  return store.onDatabase((database) =>
    database
      .prepare("SELECT thread_id AS thread FROM thread_owners WHERE tenant_id = ? AND owner = ?")
      .all(scope.tenantId, scope.ownerId)
      .map((row) => String(row.thread)),
  );
}

/** Erases the turn store's rows and then the status history, reading owned threads before `thread_owners` is deleted. */
export async function eraseWithHistory(
  store: Pick<TurnStore, "onDatabase">,
  database: InMemoryDatabase,
  target: ErasureTarget,
  eraseRows: () => Promise<StoreErasure>,
): Promise<StoreErasure> {
  const owned = ownedThreadsOf(store, target.scope);
  return withErasedHistory(database, target, await eraseRows(), owned);
}

/** `done` with the thread status history of the scope's threads (and the `owned` ones) erased from the in-memory log. */
export function withErasedHistory(
  database: InMemoryDatabase,
  target: ErasureTarget,
  done: StoreErasure,
  // Stryker disable next-line ArrayDeclaration: equivalent: no thread is named by the text the mutant puts there, nor by any other that no thread has
  owned: readonly string[] = [],
): StoreErasure {
  const { scope } = target;
  const { threads } = scopeKeysOf(database, scope);
  const isThread = new Set([...threads, ...owned]);
  let history = 0;
  for (const key of [...database.statusTransitions.keys()]) {
    const { tenantId, threadId } = threadOfStatusKey(key);
    const isIn =
      tenantId === scope.tenantId && (scope.kind === ErasureKind.Tenant || isThread.has(threadId));
    if (isIn && database.statusTransitions.delete(key)) history += 1;
  }
  const before = done.erased.thread_status_transitions ?? 0;
  return { ...done, erased: { ...done.erased, thread_status_transitions: before + history } };
}

/** A run of the query below: its run and thread ids are never null (`run_id IS NOT NULL`, the thread's key), its owner may be. */
const reachedRowOf = (row: Record<string, unknown>): ReachedRun => ({
  runId: String(row.run),
  threadId: String(row.thread),
  ...(typeof row.owner === "string" ? { ownerId: row.owner } : {}),
});

/** One page of the runs a scope reaches through a Turn store's thread-owner and turn tables, ordered by run id. */
export function reachedRuns(
  store: Pick<TurnStore, "onDatabase">,
  ...[scope, page]: Parameters<ErasureReach["reachOfScope"]>
): ReturnType<ErasureReach["reachOfScope"]> {
  const { onDatabase } = store;
  if (onDatabase === undefined) return Promise.resolve({ items: [] });
  const owner = scope.kind === ErasureKind.Owner;
  const rows = onDatabase((database) =>
    database
      .prepare(
        `SELECT DISTINCT t.run_id AS run, t.thread_id AS thread, o.owner AS owner FROM terns t
         ${owner ? "JOIN" : "LEFT JOIN"} thread_owners o ON o.tenant_id = t.tenant_id AND o.thread_id = t.thread_id
         WHERE t.tenant_id = ? AND ${owner ? "o.owner" : "t.thread_id"} = ? AND t.run_id IS NOT NULL AND t.run_id > ?
         ORDER BY t.run_id LIMIT ?`,
      )
      .all(
        scope.tenantId,
        owner ? scope.ownerId : scope.threadId,
        page.after ?? "",
        page.limit + 1,
      ),
  );
  const runs = rows.map(reachedRowOf);
  const shown = runs.slice(0, page.limit);
  const last = shown.at(-1);
  return Promise.resolve(
    runs.length > page.limit && last !== undefined
      ? { items: shown, next: last.runId }
      : { items: shown },
  );
}

/**
 * The collections beside the two that keep a swept thread's tombstone, and the build identity: ids and hashes only, the proof
 * that the tree was this application's, so it goes after the fence row, never before it.
 */
const RECORDS = Object.fromEntries(
  Object.entries(EXECUTION_RECORD_DATA_MAP.collections).filter(
    ([name]) => !["threads", "thread_owners", "agboss_execution_builds"].includes(name),
  ),
);

/**
 * Whether the record tables hold data of an ended tree (#1689): the map's keys — except a thread the retention swept. What is
 * left of one that had an owner is its tombstone (`threads.is_swept`, `thread_owners`), kept for good so that nobody else
 * claims its id. An erasure by owner or thread finds it by its own keys, so it needs no fence row: counted as data, it would
 * keep one row for every owned thread there ever was.
 */
export const recordsHoldDataOf = (database: DatabaseSync, tree: ProbedTree): boolean =>
  sqliteHoldsDataOf(database, { collections: RECORDS }, tree) ||
  (tree.threadId !== undefined &&
    database
      .prepare(
        `SELECT 1 AS found FROM threads WHERE tenant_id = ? AND id = ? AND is_swept = 0
         UNION ALL SELECT 1 FROM thread_owners o WHERE o.tenant_id = ? AND o.thread_id = ? AND NOT EXISTS (
           SELECT 1 FROM threads t WHERE t.tenant_id = o.tenant_id AND t.id = o.thread_id)
         LIMIT 1`,
      )
      .get(tree.tenantId, tree.threadId, tree.tenantId, tree.threadId) !== undefined);

/** Whether a Turn store's tables hold data of an ended tree (#1689), by the record map's keys; a store it cannot read holds. */
export function heldInTurns(
  store: Pick<TurnStore, "onDatabase">,
  tree: ProbedTree,
): Promise<boolean> {
  const { onDatabase } = store;
  if (onDatabase === undefined) return Promise.resolve(true);
  return Promise.resolve(onDatabase((database) => recordsHoldDataOf(database, tree)));
}

/** Whether the in-memory thread status history beside a Turn store holds the thread asked (#1689). */
export const heldInStatusHistory = (database: InMemoryDatabase, tree: ProbedTree): boolean =>
  [...statusHistoryRows(database)].some((row) => isRowOf(row, tree));
