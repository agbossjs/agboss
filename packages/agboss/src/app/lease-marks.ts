import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import type { ExecutionLeases } from "./execution-leases.js";

/**
 * The marks of a tree's lease row as the app asks them (#909, #1341b): the cancel's and the stop's,
 * each written once durable and idempotent, read together by `markedOf`.
 */
export const leaseMarksOf = (
  repository: ExecutionLeaseRepository,
): Pick<
  ExecutionLeases,
  | "requestCancel"
  | "isCancelRequested"
  | "requestStop"
  | "stopOf"
  | "markedOf"
  | "requestPause"
  | "unpause"
  | "pauseOf"
  | "raiseFrameworkHold"
  | "clearFrameworkHold"
  | "listFrameworkHolds"
> => ({
  requestCancel: (tree, transition) => repository.requestCancel(tree, transition),
  isCancelRequested: (tree) => repository.isCancelRequested(tree),
  requestStop: (tree, mode, transition) => repository.requestStop(tree, mode, transition),
  stopOf: (tree) => repository.stopOf(tree),
  markedOf: (tree) => repository.markedOf(tree),
  requestPause: (tree, request, transition) => repository.requestPause(tree, request, transition),
  unpause: (tree, transition) => repository.unpause(tree, transition),
  pauseOf: (tree) => repository.pauseOf(tree),
  raiseFrameworkHold: (tree, request, transition) =>
    repository.raiseFrameworkHold(tree, request, transition),
  clearFrameworkHold: (tree, transition) => repository.clearFrameworkHold(tree, transition),
  listFrameworkHolds: (query) => repository.listFrameworkHolds(query),
});
