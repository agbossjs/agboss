import type { Class } from "../components/injection.js";
import { ragMeta } from "../components/rag.js";
import {
  DataKey,
  DataKind,
  ErasureAction,
  dataMapOf,
  type DataMap,
} from "../infrastructure/data-map.js";
import { RagScope } from "./types.js";

/** One collection of a knowledge base: its passages, kept per the scope the `@Rag` declares. */
const collectionOf = (scope: RagScope): DataMap["collections"][string] => {
  if (scope === RagScope.Shared)
    return { erasure: ErasureAction.Keep, keys: {}, columns: { text: DataKind.None } };
  const owner = scope === RagScope.Owner;
  return {
    erasure: ErasureAction.Delete,
    keys: { [DataKey.Tenant]: "tenant_id", ...(owner ? { [DataKey.Owner]: "owner_id" } : {}) },
    columns: {
      tenant_id: DataKind.None,
      ...(owner ? { owner_id: DataKind.None } : {}),
      text: DataKind.Payload,
    },
  };
};

/**
 * The data map of a knowledge base (#1470, ADR-0037): the map its class declares (`static dataMap`,
 * for a source that keeps its passages under its own names), else the one its `@Rag({ scope })`
 * implies — `Shared` is kept (one public corpus), `Tenant` and `Custom` are deleted by tenant,
 * `Owner` by tenant and owner. One logical collection, named after the `@Rag`.
 */
export function ragDataMapOf(source: Class): DataMap {
  const declared = dataMapOf(source);
  if (declared !== undefined) return declared;
  const { name, scope } = ragMeta(source);
  return { collections: { [name]: collectionOf(scope) } };
}
