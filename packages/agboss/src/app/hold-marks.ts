import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";

/**
 * The marks of a tree's fence row as the app asks them of the lease store: the stop (#1341b), the operator's
 * pause (#1341c) and the framework's hold (#1458, ADR-0040).
 */
export type TreeMarkOps = Pick<
  ExecutionLeaseRepository,
  | "requestStop"
  | "stopOf"
  | "markedOf"
  | "requestPause"
  | "unpause"
  | "pauseOf"
  | "raiseFrameworkHold"
  | "clearFrameworkHold"
  | "listFrameworkHolds"
>;
