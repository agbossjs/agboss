import type { ExecutionLeaseRepository } from "./execution-lease-contract.js";

type DemandReads = Pick<
  ExecutionLeaseRepository,
  "countUnfinishedErasures" | "filterLiveLeases" | "countDueHoldActions" | "planHoldAction"
>;

/**
 * The optional parts of a lease store the wake demand needs (#786) for a store that wraps it: only those it has, bound to
 * it. A wrapper that declared them always would say it can count where the store behind it cannot.
 */
export function demandReadsOf(leases: DemandReads): DemandReads {
  const count = leases.countUnfinishedErasures?.bind(leases);
  const live = leases.filterLiveLeases?.bind(leases);
  const holds = leases.countDueHoldActions?.bind(leases);
  const plan = leases.planHoldAction?.bind(leases);
  return {
    ...(count === undefined ? {} : { countUnfinishedErasures: count }),
    ...(live === undefined ? {} : { filterLiveLeases: live }),
    ...(holds === undefined ? {} : { countDueHoldActions: holds }),
    ...(plan === undefined ? {} : { planHoldAction: plan }),
  };
}
