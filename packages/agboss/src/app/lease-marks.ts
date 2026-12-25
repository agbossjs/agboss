import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import type { ExecutionLeases } from "./execution-leases.js";
import { checkedInterruptMode } from "./interrupt-mode.js";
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
> => ({
  requestCancel: (...args) => repository.requestCancel(...args),
  isCancelRequested: (tree) => repository.isCancelRequested(tree),
  // whatever store the application lists: a mode no store can read back never reaches it (#1626)
  requestStop: async (tree, mode, transition) =>
    repository.requestStop(tree, checkedInterruptMode("StopOptions", mode), transition),
  stopOf: (tree) => repository.stopOf(tree),
  markedOf: (tree) => repository.markedOf(tree),
  requestPause: async (tree, request, transition) => {
    checkedInterruptMode("PauseExecutionOptions", request.mode);
    return repository.requestPause(tree, request, transition);
  },
  unpause: (tree, transition) => repository.unpause(tree, transition),
  pauseOf: (tree) => repository.pauseOf(tree),
  raiseFrameworkHold: (tree, request, transition) =>
    repository.raiseFrameworkHold(tree, request, transition),
  clearFrameworkHold: (tree, transition, holdEpoch) =>
    repository.clearFrameworkHold(tree, transition, holdEpoch),
  listFrameworkHolds: (query) => repository.listFrameworkHolds(query),
  recordSteer: (tree, recording) => repository.recordSteer(tree, recording),
});

/** Where a tree's agents read an operator's directive (#1529): the instance's stores and keys. */
export const steeringOf = (
  infrastructure: Pick<
    Infrastructure,
    "executionLeases" | "executionHistory" | "steerSeal" | "payloadCodec" | "clock" | "logger"
  >,
): SteerSeam => ({
  leases: infrastructure.executionLeases,
  history: infrastructure.executionHistory,
  clock: infrastructure.clock,
  log: frameworkLogOf(infrastructure.logger, infrastructure.clock),
  ...(infrastructure.steerSeal === undefined ? {} : { seal: infrastructure.steerSeal }),
  ...(infrastructure.payloadCodec === undefined ? {} : { codec: infrastructure.payloadCodec }),
});
