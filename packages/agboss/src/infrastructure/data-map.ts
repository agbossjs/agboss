/**
 * The data map of a store (#1470, ADR-0037): where personal data lies in what a store keeps. Every
 * store class declares one (`static dataMap`), the way it declares its backend (`static store`);
 * erasure (#1471), retention sweeps and trace mining (#1030) read the same declaration, and a
 * listed store without one is refused at assembly (`[store.data-map-missing]`).
 *
 * The map names collections (a SQL table, a MongoDB collection, an object prefix) and, in each,
 * the kind of data every column holds. It never inspects a value: classifying the fields inside a
 * payload is the PII policies' job.
 */

/** What a column holds. */
export enum DataKind {
  /** Free or structured content a person or a model wrote: inputs, outputs, scope values, answers, file bytes. */
  Payload = "payload",
  /** An identity: who answered, who was assigned, who gave a command (an actor, #1471). */
  Identity = "identity",
  /** A money or token amount, kept for accounting. */
  Amount = "amount",
  /** Nothing personal: an opaque id, a key, a hash, a state, a time, a counter, a token. */
  None = "none",
}

/** What erasure does to a collection's rows (#1469). */
export enum ErasureAction {
  /** The rows are deleted. */
  Delete = "delete",
  /** The rows stay with their idempotency key or mark; their payload columns are nulled. */
  PayloadTombstone = "payload-tombstone",
  /** The row stays; the free-text columns named as payloads are cleared. */
  ClearField = "clear-field",
  /** The rows stay: metadata only (ids, fence state, amounts), no personal data. */
  Keep = "keep",
}

/** A key an erasure selects rows by. */
export enum DataKey {
  Tenant = "tenant",
  Owner = "owner",
  Thread = "thread",
  /** The tree's root execution id: the column holds the root's id and nothing else. */
  Root = "root",
  /**
   * Any execution of a tree — its root, a child, a recursion level or an attempt: the column holds the id of an
   * execution that belongs to a tree, and an erasure resolves every execution id of the tree before it selects.
   */
  Execution = "execution",
}

/** One collection of a store. */
export interface DataMapCollection {
  /** What erasure does to its rows. */
  readonly erasure: ErasureAction;
  /**
   * The column each key is carried in: only the keys the rows really have, each a column of
   * `columns`. A key left out cannot select the collection's rows (an erasure by it does not reach them).
   */
  readonly keys: Readonly<Partial<Record<DataKey, string>>>;
  /**
   * How a key column encodes the keys, when one column carries several (a scope id that is the
   * tenant and the owner together): said in words for the reader of `describe` and of the erasure.
   */
  readonly keyDescription?: string;
  /** Every column the collection has, with what it holds: a new column without an entry fails conformance. */
  readonly columns: Readonly<Record<string, DataKind>>;
  /**
   * The columns an actor's identity sits in — an `Identity` column, or the column of a payload (a
   * JSON record) that embeds one, as a pause's answer does: where an actor's anonymisation
   * rewrites (#1471). Absent: the collection holds no actor.
   */
  readonly actorColumns?: readonly string[];
}

/** What a store class declares as its `static dataMap` (#1470). */
export interface DataMap {
  readonly collections: Readonly<Record<string, DataMapCollection>>;
}

/** A store that keeps nothing of a person: its declaration says so. */
export const NO_DATA: DataMap = { collections: {} };

/** What is wrong with `declared` as a `DataMap`; `undefined` when it is one. */
export function dataMapProblemOf(declared: unknown): string | undefined {
  if (typeof declared !== "object" || declared === null) return "is no { collections } object";
  const collections: unknown = Reflect.get(declared, "collections");
  if (typeof collections !== "object" || collections === null) return "has no collections object";
  for (const [name, collection] of Object.entries(collections)) {
    const problem = collectionProblemOf(collection as unknown);
    if (problem !== undefined) return `collection "${name}" ${problem}`;
  }
  return undefined;
}

const ERASURES: readonly unknown[] = Object.values(ErasureAction);
const KINDS: readonly unknown[] = Object.values(DataKind);
const KEYS: readonly unknown[] = Object.values(DataKey);

/** What is wrong with one declared collection. */
function collectionProblemOf(collection: unknown): string | undefined {
  if (typeof collection !== "object" || collection === null) return "is no object";
  if (!ERASURES.includes(Reflect.get(collection, "erasure"))) return "names no ErasureAction";
  const columns: unknown = Reflect.get(collection, "columns");
  const keys: unknown = Reflect.get(collection, "keys");
  if (typeof columns !== "object" || columns === null) return "has no columns object";
  if (typeof keys !== "object" || keys === null) return "has no keys object";
  return (
    columnsProblemOf(columns) ??
    keysProblemOf(keys, columns) ??
    actorsProblemOf(Reflect.get(collection, "actorColumns"), columns)
  );
}

const columnsProblemOf = (columns: object): string | undefined => {
  const unknownKind = Object.entries(columns).find(([, kind]) => !KINDS.includes(kind));
  return unknownKind === undefined ? undefined : `column "${unknownKind[0]}" names no DataKind`;
};

const keysProblemOf = (keys: object, columns: object): string | undefined => {
  const bad = Object.entries(keys).find(
    ([key, column]) => !KEYS.includes(key) || !Object.hasOwn(columns, String(column)),
  );
  return bad === undefined
    ? undefined
    : `key "${bad[0]}" is no DataKey or names a column the collection does not have`;
};

const actorsProblemOf = (actors: unknown, columns: object): string | undefined => {
  if (actors === undefined) return undefined;
  if (!Array.isArray(actors)) return "has actorColumns that is no array";
  const named = (actors as unknown[]).map((column) => (typeof column === "string" ? column : ""));
  const bad = named.find((column) => !Object.hasOwn(columns, column));
  return bad === undefined ? undefined : `names actor column "${bad}" that is no column of it`;
};

/** A store class's `static dataMap`, as declared; `undefined` for a class without one. */
export function dataMapOf(store: object): DataMap | undefined {
  try {
    const declared: unknown = Reflect.get(store, "dataMap");
    return dataMapProblemOf(declared) === undefined ? (declared as DataMap) : undefined;
  } catch {
    return undefined;
  }
}
