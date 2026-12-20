import type { Expiry } from "./expiry.js";
import type { ExecutionRecordRepository } from "./execution-record.repository.js";
import type { ExecutionStreamRepository } from "./execution-stream.repository.js";
import { endedTreeOf } from "./ended-tree.js";

/**
 * The executions' streams (#1613) the sweep removes: each once its own `expiresAt` has passed and its tree ended (the
 * recorder sets the expiry when the root ends, from `retention.executionStream`); with no records to tell it by, none.
 */
export const streamsExpiry = (sources: {
  readonly executionStreams?: ExecutionStreamRepository | undefined;
  readonly treeRecords?: Pick<ExecutionRecordRepository, "findByTenantIdAndRunId"> | undefined;
}): Expiry => {
  const { executionStreams, treeRecords } = sources;
  return {
    what: "the expired execution streams",
    remove:
      executionStreams &&
      treeRecords &&
      ((now) => executionStreams.deleteExpired(now, endedTreeOf(treeRecords))),
    // due as of now: the stream carries its own expiry
    retention: 0,
  };
};
