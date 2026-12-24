import { fenceGcBlockersOf } from "../infrastructure/tree-data-probe.js";
import { erasureStoresOf, type ErasureStoreSources } from "./erasure-stores.js";

/**
 * The stores of an instance that stop the GC of fence rows (#1689): each one an erasure reaches that has no `holdsDataOf`,
 * as `name (Class)` — what `agboss doctor` shows and the sweep reports once as `retention.fence-gc-blocked-by-store`.
 */
export const fenceGcBlockersOfInstance = (infrastructure: ErasureStoreSources): readonly string[] =>
  fenceGcBlockersOf(erasureStoresOf(infrastructure));
