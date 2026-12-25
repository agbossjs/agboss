/** What a store of your own names for the GC of ended trees' fence rows (#1689): whether it still holds a tree's data. Re-exported by the root entry. */
export type {
  HoldsDataOfEach,
  ProbedTree,
  TreeDataProbe,
} from "../infrastructure/tree-data-probe.js";
export { TreeGone, type ClaimedExecution } from "../infrastructure/tree-gone.js";
/** The open children a recovery sweep pages through, to find the ended trees that still have some (#1892). */
export type {
  OpenChild,
  OpenChildPage,
  WithdrawalLease,
} from "../infrastructure/child-queue-results.js";
export type { IsSweepOver } from "../infrastructure/expiry.js";
