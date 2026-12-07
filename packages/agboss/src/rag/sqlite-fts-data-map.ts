import { DataKey, DataKind, ErasureAction, type DataMap } from "../infrastructure/data-map.js";

/**
 * What `SqliteFtsRagSource` keeps (#1470, ADR-0037), named as its index file names it: the passages
 * (`chunks`, an FTS5 table) and the files they were built from (`files`). Both carry `scope_id`,
 * which is the whole key of a row — a JSON array `[tenantId, scopeId]` (an owner's or a custom key
 * is unique within a tenant only), or the empty text for the one shared corpus, which no erasure
 * selects.
 */
const KEY_DESCRIPTION =
  "scope_id is the JSON array [tenantId, scopeId]: the tenant first, then the scope's id (the owner's for RagScope.Owner, the tenant's own id for RagScope.Tenant); \"\" is the shared corpus";

export const SQLITE_FTS_DATA_MAP: DataMap = {
  collections: {
    chunks: {
      erasure: ErasureAction.Delete,
      keys: { [DataKey.Tenant]: "scope_id", [DataKey.Owner]: "scope_id" },
      keyDescription: KEY_DESCRIPTION,
      columns: {
        scope_id: DataKind.None,
        id: DataKind.None,
        source: DataKind.Payload,
        text: DataKind.Payload,
      },
    },
    files: {
      erasure: ErasureAction.Delete,
      keys: { [DataKey.Tenant]: "scope_id", [DataKey.Owner]: "scope_id" },
      keyDescription: KEY_DESCRIPTION,
      columns: { scope_id: DataKind.None, source: DataKind.None, hash: DataKind.None },
    },
  },
};
