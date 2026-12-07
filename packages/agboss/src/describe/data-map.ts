import type { Class } from "../components/injection.js";
import { tokenName } from "../components/injection.js";
import { ragDataMapOf } from "../rag/rag-data-map.js";
import type { ImplementationChoice } from "../application/implementations.js";
import {
  DataKind,
  dataMapOf,
  type DataKey,
  type DataMap,
  type DataMapCollection,
  type ErasureAction,
} from "../infrastructure/data-map.js";

/** One collection of a store's data map, as `describe` shows it (#1470). */
export interface DescribedCollection {
  readonly name: string;
  /** The kinds of data its columns hold (`none` columns left out), in a fixed order. */
  readonly holds: readonly DataKind[];
  readonly erasure: ErasureAction;
  /** Each key the rows carry, with the column that carries it. */
  readonly keys: Readonly<Partial<Record<DataKey, string>>>;
  /** Where an actor's identity sits; empty when the collection holds none. */
  readonly actorColumns: readonly string[];
  /** How a shared key column encodes the keys; absent when each key has its own column. */
  readonly keyDescription?: string;
}

/** One store of the application and what it keeps of a person. */
export interface DescribedDataMap {
  /** The store contract (`ExecutionRecordRepository`). */
  readonly store: string;
  /** The class the application uses for it. */
  readonly implementation: string;
  /** The collections it keeps. */
  readonly collections: readonly DescribedCollection[];
}

const ORDER: readonly DataKind[] = [DataKind.Payload, DataKind.Identity, DataKind.Amount];

const collectionOf = (name: string, found: DataMapCollection): DescribedCollection => {
  const kinds = new Set(Object.values(found.columns));
  return {
    name,
    holds: ORDER.filter((kind) => kinds.has(kind)),
    erasure: found.erasure,
    keys: found.keys,
    actorColumns: found.actorColumns ?? [],
    ...(found.keyDescription === undefined ? {} : { keyDescription: found.keyDescription }),
  };
};

const describedOf = (store: string, implementation: Class, map: DataMap): DescribedDataMap => ({
  store,
  implementation: tokenName(implementation),
  collections: Object.entries(map.collections).map(([name, found]) => collectionOf(name, found)),
});

/**
 * The data map of each store the application runs on, then of each knowledge base (`@Rag`, whose
 * map its scope implies unless its class declares one), for `agboss describe`.
 */
export function describedDataMapsOf(
  choices: readonly ImplementationChoice[],
  rags: readonly Class[] = [],
): readonly DescribedDataMap[] {
  return [
    ...choices.flatMap((choice) => {
      const map = dataMapOf(choice.implementation);
      return map === undefined
        ? []
        : [describedOf(tokenName(choice.contract), choice.implementation, map)];
    }),
    ...[...new Set(rags)].map((rag) => describedOf("RagSource", rag, ragDataMapOf(rag))),
  ];
}

/** `data map` and a line per collection: `  threads: holds none; erasure delete; keys tenant=tenant_id`. */
export function dataMapLines(maps: readonly DescribedDataMap[]): string[] {
  return [
    "data map",
    ...maps.flatMap((map) => [
      `  ${map.store} → ${map.implementation}`,
      ...map.collections.map((one) => {
        const keys = Object.entries(one.keys).map(([key, column]) => `${key}=${column}`);
        const actor = one.actorColumns.length === 0 ? "" : `; actor ${one.actorColumns.join(", ")}`;
        return `    ${one.name}: holds ${one.holds.join(", ") || "none"}; erasure ${one.erasure}; keys ${keys.join(", ") || "none"}${actor}${one.keyDescription === undefined ? "" : ` (${one.keyDescription})`}`;
      }),
    ]),
  ];
}
