import { DataKey, DataKind, ErasureAction, type DataMapCollection } from "./data-map.js";

/** Shorthand for writing the per-contract data maps (#1470): the kinds, actions and keys, and one collection read from its columns by kind. */
export const { Payload, Identity, Amount, None } = DataKind;
export const { Delete, PayloadTombstone, ClearField, Keep } = ErasureAction;
export const { Tenant, Owner, Thread, Root, Execution } = DataKey;

/** The columns of a collection by kind: `{ [DataKind.Payload]: "a, b" }`. */
function columnsOf(
  byKind: Readonly<Partial<Record<DataKind, string>>>,
): Readonly<Record<string, DataKind>> {
  const columns: Record<string, DataKind> = {};
  for (const kind of Object.values(DataKind))
    for (const name of (byKind[kind] ?? "").split(",").map((text) => text.trim()))
      if (name !== "") columns[name] = kind;
  return columns;
}

/** One collection, its columns read from `byKind`. */
export const collection = (
  erasure: ErasureAction,
  keys: DataMapCollection["keys"],
  byKind: Readonly<Partial<Record<DataKind, string>>>,
  actorColumns?: readonly string[],
): DataMapCollection => ({
  erasure,
  keys,
  columns: columnsOf(byKind),
  ...(actorColumns === undefined ? {} : { actorColumns }),
});
