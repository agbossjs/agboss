import { ErasureKind, type ErasureTarget, type StoreErasure } from "./execution-erasure.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { scopeKeysOf } from "./in-memory-erase.js";
import { erasedByMap, type ScopeKeys } from "./sqlite/sqlite-erase-by-map.js";
import { EXECUTION_RECORD_DATA_MAP } from "./store-data-maps.js";
import type { TurnStore } from "../turns/index.js";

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

/** `done` with the thread status history of the scope's threads erased from the in-memory log. */
export function withErasedHistory(
  database: InMemoryDatabase,
  target: ErasureTarget,
  done: StoreErasure,
): StoreErasure {
  const { scope } = target;
  const { threads } = scopeKeysOf(database, scope);
  const isThread = new Set(threads);
  let history = 0;
  for (const key of [...database.statusTransitions.keys()]) {
    const [tenantId = "", threadId = ""] = JSON.parse(key) as string[];
    const isIn =
      tenantId === scope.tenantId && (scope.kind === ErasureKind.Tenant || isThread.has(threadId));
    if (isIn && database.statusTransitions.delete(key)) history += 1;
  }
  const before = done.erased.thread_status_transitions ?? 0;
  return { ...done, erased: { ...done.erased, thread_status_transitions: before + history } };
}
