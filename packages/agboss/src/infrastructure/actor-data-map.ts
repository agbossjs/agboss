import type { DataMapCollection } from "./data-map.js";
import { Identity, None, Delete, Tenant, collection } from "./data-map-builders.js";

/** The collections of the actor index and the actor rewrites (#1471), declared in the pause store's data map. */
export const ACTOR_COLLECTIONS: Readonly<Record<string, DataMapCollection>> = {
  // #1471: which rows name which actor — kept equal to the rows by the stores' writes and by `AFTER DELETE` triggers,
  // so an owner's or a thread's erasure clears it with the rows it indexes; a tenant's erasure deletes it by tenant
  agboss_actor_index: collection(
    Delete,
    { [Tenant]: "tenant_id" },
    { [Identity]: "actor_id", [None]: "tenant_id, store, ref" },
    ["actor_id"],
  ),
  // #1471: the anonymised actors of a tenant, by one-way lookup hash: pseudonyms and key checks, never an id
  agboss_actor_rewrites: collection(
    Delete,
    { [Tenant]: "tenant_id" },
    { [None]: "tenant_id, lookup_hash, pseudonym, anonymise_org_id, key_checks" },
  ),
};
