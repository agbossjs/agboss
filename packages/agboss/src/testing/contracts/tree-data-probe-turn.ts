import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { ExecutionRecordRepository } from "../../infrastructure/execution-record.repository.js";
import { usd } from "../../units/index.js";

/** The turn of a child's run in its thread: a row the record store finds by the run's own id (`run_id`), never by its root. */
export const plantedTurn = (keys: {
  readonly tenantId: string;
  readonly threadId: string;
  readonly child: string;
}): Parameters<ExecutionRecordRepository["append"]>[0] => ({
  runId: keys.child,
  threadId: keys.threadId,
  tenantId: keys.tenantId,
  workflow: "desk-workflow",
  task: "asked",
  replyWith: "answered",
  status: ExecutionRecordStatus.Answered,
  stopReason: "",
  route: [],
  steps: [],
  costUsd: usd(0),
  promptVersion: "p1",
  modelVersion: "m1",
  replayOf: null,
  configVersion: "1.0.0",
  configHash: "hash",
});
