import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import type { ExecutionLeases } from "./execution-leases.js";
import type { SteerSeam } from "../graph/agent-loop/steer-seam.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import { frameworkLogOf } from "../infrastructure/logger.js";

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
  | "recordSteer"
  | "pendingSteerOf"
  | "claimSteer"
  | "clearSteer"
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
  recordSteer: (tree, recording) => repository.recordSteer(tree, recording),
  pendingSteerOf: (tree) => repository.pendingSteerOf(tree),
  claimSteer: (tree, steerId, claimKey) => repository.claimSteer(tree, steerId, claimKey),
  clearSteer: (tree, steerId) => repository.clearSteer(tree, steerId),
});

/** Where a tree's agents read an operator's directive (#1529): the instance's stores and keys. */
export const steeringOf = (
  infrastructure: Pick<
    Infrastructure,
    "executionLeases" | "executionHistory" | "steerSeal" | "clock" | "logger"
  >,
): SteerSeam => ({
  leases: infrastructure.executionLeases,
  history: infrastructure.executionHistory,
  clock: infrastructure.clock,
  log: frameworkLogOf(infrastructure.logger, infrastructure.clock),
  ...(infrastructure.steerSeal === undefined ? {} : { seal: infrastructure.steerSeal }),
});
