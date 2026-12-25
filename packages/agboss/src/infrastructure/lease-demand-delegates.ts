import type { ExecutionLeaseRepository } from "./execution-lease-contract.js";

const READS = [
  "countUnfinishedErasures",
  "filterLiveLeases",
  "filterRetiredLeases",
  "countDueHoldActions",
  "planHoldAction",
  "wakeVersionOf",
  "refuseWake",
  "findWaitingRows",
  "countRefusedWork",
  "sweepWakeRefusals",
  "isLeaseRemoved",
] as const;
type DemandReads = Pick<ExecutionLeaseRepository, (typeof READS)[number]>;

/**
 * The optional parts of a lease store the wake demand (#786) and a wait for a lease (#1876) need, for a store that wraps it: only those it has, bound to
 * it. A wrapper that declared them always would say it can count where the store behind it cannot.
 */
export const demandReadsOf = (leases: DemandReads): DemandReads =>
  Object.fromEntries(
    READS.flatMap((name) => {
      const read = leases[name] as ((...args: never[]) => unknown) | undefined;
      return read === undefined ? [] : [[name, read.bind(leases)]];
    }),
  );
