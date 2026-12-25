import { ClusterFenceRows } from "../../infrastructure/cluster-fence-rows.js";
import { DataKind, dataMapOf, ErasureAction, type DataMap } from "../../infrastructure/data-map.js";
import { CANARY_MARK, type Canary, type ErasureStores, type RawRow } from "./erasure-data.js";

/**
 * The canary sweep (#1472): the raw rows of a backend, read for the canaries a plan planted — where each one is, which of a
 * data map's payload and identity columns the plan reached, and which a store's rows still hold after an erasure.
 */

/** Where a canary was found: the collection and column of a raw row. */
export interface Hit {
  readonly canary: Canary;
  readonly collection: string;
  readonly column: string;
}

/** Every place of `rows` where one of `canaries` is (a canary is found as text inside a cell, a JSON document's too). */
export function hitsOf(rows: readonly RawRow[], canaries: readonly Canary[]): readonly Hit[] {
  return rows.flatMap(({ collection, cells }) =>
    Object.entries(cells).flatMap(([column, text]) =>
      canaries
        .filter((canary) => text.includes(canary.text))
        .map((canary) => ({ canary, collection, column })),
    ),
  );
}

/** The `collection.column` of every cell of `rows` that holds some canary. */
export function plantedColumns(rows: readonly RawRow[]): ReadonlySet<string> {
  return new Set(
    rows.flatMap(({ collection, cells }) =>
      Object.entries(cells)
        .filter(([, text]) => text.includes(CANARY_MARK))
        .map(([column]) => `${collection}.${column}`),
    ),
  );
}

const STORE_NAMES: readonly (keyof ErasureStores)[] = [
  "leases",
  "records",
  "pausedExecutions",
  "executionTrees",
  "checkpointer",
  "meshRequests",
  "a2aTasks",
  "a2aFiles",
  "a2aDirectMessages",
  "executionHistory",
  "childQueue",
  "rootQueue",
  "reflectionRollups",
  "executionStreams",
  "experiments",
  "schedules",
  "fencedEffects",
  "outboundCalls",
];

/**
 * The data maps of a world's stores (#1596): each store's own and, for a cluster lease store, its database store's — the rows
 * it hands to the database (the fence row's pending directive and pause reason) are what it keeps of a person in another
 * backend, swept and proved as its own. A world whose stores span two backends reads the rows of both (`rawRows`).
 */
export function dataMapsOf(stores: ErasureStores): readonly DataMap[] {
  return STORE_NAMES.flatMap((name) => {
    const store = stores[name];
    if (store === undefined) return [];
    const elsewhere = store instanceof ClusterFenceRows ? store.databaseDataMap() : undefined;
    return [dataMapOf(store.constructor), elsewhere].filter((map) => map !== undefined);
  });
}

/** The columns a store's data map says hold a payload or an identity, in collections an erasure acts on. */
export function sensitiveColumnsOf(stores: ErasureStores): readonly string[] {
  const found = new Set<string>();
  for (const map of dataMapsOf(stores)) {
    for (const [collection, declared] of Object.entries(map.collections)) {
      if (declared.erasure === ErasureAction.Keep) continue;
      for (const [column, kind] of Object.entries(declared.columns))
        if (kind === DataKind.Payload || kind === DataKind.Identity)
          found.add(`${collection}.${column}`);
    }
  }
  return [...found].sort();
}

/**
 * The columns the data map calls sensitive that no canary reached: the plan is blind there, so a store that forgets the
 * column would pass. Each is a failure (AC1) unless the contract reviewed it as `unplantable`, with a reason.
 */
export const gapsOf = (
  stores: ErasureStores,
  rows: readonly RawRow[],
  unplantable: ReadonlySet<string>,
): readonly string[] => {
  const planted = plantedColumns(rows);
  return sensitiveColumnsOf(stores).filter(
    (column) => !planted.has(column) && !unplantable.has(column),
  );
};

/**
 * The collections that hold an actor's identity (an `Identity` column or `actorColumns`): a leftover in one of them is never
 * excused by a report's `notSelected` — an identity that outlives its erasure is a leak, said aloud or not.
 */
export function actorBearingOf(stores: ErasureStores): ReadonlySet<string> {
  const found = new Set<string>();
  for (const map of dataMapsOf(stores))
    for (const [collection, declared] of Object.entries(map.collections))
      if (
        (declared.actorColumns ?? []).length > 0 ||
        Object.values(declared.columns).includes(DataKind.Identity)
      )
        found.add(collection);
  return found;
}

/** Every collection a world's stores declare, with the columns each declares: the union of their data maps. */
export function declaredColumnsOf(stores: ErasureStores): ReadonlyMap<string, ReadonlySet<string>> {
  const found = new Map<string, Set<string>>();
  for (const map of dataMapsOf(stores)) {
    for (const [collection, declared] of Object.entries(map.collections)) {
      const columns = found.get(collection) ?? new Set<string>();
      for (const column of Object.keys(declared.columns)) columns.add(column);
      found.set(collection, columns);
    }
  }
  return found;
}

/** The `collection` or `collection.column` of every raw row's collection and cell the data maps do not declare. */
export function undeclaredIn(stores: ErasureStores, rows: readonly RawRow[]): readonly string[] {
  const declared = declaredColumnsOf(stores);
  const found = new Set<string>();
  for (const { collection, cells } of rows) {
    const columns = declared.get(collection);
    if (columns === undefined) found.add(collection);
    else
      for (const column of Object.keys(cells))
        if (!columns.has(column)) found.add(`${collection}.${column}`);
  }
  return [...found].sort();
}
