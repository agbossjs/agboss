import { Delete, Keep, None, Tenant, collection } from "./data-map-builders.js";

/**
 * What the two queues keep of each tenant for the fair claim (#1616): its virtual time and how many claims it made, keyed by the
 * tenant alone — an erasure of the tenant deletes the row, so no trace of its id stays in the queue's state. Both queues' data
 * maps list it; whichever store is erased deletes it, the other finds none. The
 * queues' own virtual time and the sums it moves by are numbers of no tenant: an erasure keeps them.
 */
export const TENANT_QUEUE_STATE_COLLECTIONS = {
  tenant_queue_state: collection(
    Delete,
    { [Tenant]: "tenant_id" },
    { [None]: "tenant_id, virtual_time, claimed_total, updated_at" },
  ),
  queue_system_time: collection(Keep, {}, { [None]: "id, virtual_time" }),
  queue_waiting_shares: collection(
    Keep,
    {},
    { [None]: "queue, is_weighted, tenants, shares, claims_left" },
  ),
};
