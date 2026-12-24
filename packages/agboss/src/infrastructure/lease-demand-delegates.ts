import type { ExecutionLeaseRepository } from "./execution-lease-contract.js";

type DemandReads = Pick<ExecutionLeaseRepository, "countUnfinishedErasures" | "filterLiveLeases">;

/**
 * The optional reads of a lease store (#786) for a store that wraps it: only those it has, bound to it. A wrapper that
 * declared them always would say it can count where the store behind it cannot.
 */
export function demandReadsOf(leases: DemandReads): DemandReads {
  const count = leases.countUnfinishedErasures?.bind(leases);
  const live = leases.filterLiveLeases?.bind(leases);
  return {
    ...(count === undefined ? {} : { countUnfinishedErasures: count }),
    ...(live === undefined ? {} : { filterLiveLeases: live }),
  };
}
