import { Delete, None, Tenant, collection } from "./data-map-builders.js";

/**
 * What the two queues keep of each tenant for the fair claim (#1616): its virtual time, its last claim's start and how many claims it made, keyed by the
 * tenant alone — an erasure of the tenant deletes the row, so no trace of its id stays in the queue's state. Both queues' data
 * maps list it; whichever store is erased deletes it, the other finds none.
 */
export const TENANT_QUEUE_STATE_COLLECTIONS = {
  tenant_queue_state: collection(
    Delete,
    { [Tenant]: "tenant_id" },
    { [None]: "tenant_id, virtual_time, last_start_time, claimed_total, updated_at" },
  ),
};
