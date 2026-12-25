import type { Infrastructure } from "./contracts.js";
import { storeDescriptorOf } from "./store-descriptor.js";

/** The backend a store's class declares: `static store`. Read from its prototype's constructor, so a proxy over a store declares what the store does. */
export function backendOfStore(store: object): string | undefined {
  const prototype: object | null = Object.getPrototypeOf(store) as object | null;
  const { backend } = storeDescriptorOf(prototype?.constructor ?? store);
  return backend === "" ? undefined : backend;
}

/**
 * Whether two stores may be on different backends (`static store = { backend }`).
 * Fail-closed: when either omits `static store`, or their backends differ, returns `true`.
 */
export function areBackendsDifferent(first: object, second: object): boolean {
  const a = backendOfStore(first);
  const b = backendOfStore(second);
  return a === undefined || b === undefined || a !== b;
}

/** Whether a single queue cannot see the rows of `executionLeases` (`static store = { backend }`). */
export function isQueueLeasesElsewhere(
  queue: object,
  executionLeases: Infrastructure["executionLeases"],
): boolean {
  const backend = leaseBackendOf(executionLeases);
  return backend === undefined || backendOfStore(queue) !== backend;
}

/** The database that has the leases' rows: a cluster's leases (`@ClusterStorage`) are mirrored into the application's own. */
function leaseBackendOf(leases: Infrastructure["executionLeases"]): string | undefined {
  const { databaseBackend } = leases as { databaseBackend?: () => string | undefined };
  return databaseBackend === undefined ? backendOfStore(leases) : databaseBackend.call(leases);
}

/** Whether the child queue's store has the rows of the leases (#1897): both declare one backend. */
export function leasesBesideChildren({
  executionLeases,
  childQueue,
}: Pick<Infrastructure, "executionLeases" | "childQueue">): boolean {
  const backend = leaseBackendOf(executionLeases);
  return backend !== undefined && backendOfStore(childQueue) === backend;
}

/**
 * Whether a durable queue cannot see the rows of the leases (#1616): they are of two backends, or one of them does not declare its own
 * (`static store = { backend }`). A claimed row without a lease row is then taken for a run at work, not for a dead worker's: a run
 * that is uncounted would let its tenant pass the cap, one that is counted too long waits for the recovery sweep.
 */
export function leasesElsewhere({
  executionLeases,
  rootQueue,
  childQueue,
}: Pick<Infrastructure, "executionLeases" | "rootQueue" | "childQueue">): boolean {
  const backend = leaseBackendOf(executionLeases);
  return (
    backend === undefined ||
    [rootQueue, childQueue].some((queue) => backendOfStore(queue) !== backend)
  );
}
