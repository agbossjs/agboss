import { Delete, Keep, None, Tenant, collection } from "./data-map-builders.js";

/**
 * What the two queues keep of each tenant for the fair claim (#1616): at each level its virtual time and how many claims it made, keyed by the
 * tenant and the level — an erasure of the tenant deletes the row, so no trace of its id stays in the queue's state. Both queues' data
 * maps list it; whichever store is erased deletes it, the other finds none. The
 * levels' own virtual times and the sums they move by are numbers of no tenant: an erasure keeps them.
 */
export const TENANT_QUEUE_STATE_COLLECTIONS = {
  tenant_queue_state: collection(
    Delete,
    { [Tenant]: "tenant_id" },
    { [None]: "tenant_id, queue, depth, virtual_time, claimed_total, updated_at" },
  ),
  queue_system_time: collection(Keep, {}, { [None]: "queue, depth, virtual_time, updated_at" }),
  queue_waiting_shares: collection(
    Keep,
    {},
    { [None]: "queue, depth, is_weighted, tenants, shares, claims_left" },
  ),
};
