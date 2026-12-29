import { ExecutionRecordStatus } from "../../infrastructure/execution-record-status.js";
import type { QueuedRootExecution } from "../../infrastructure/root-execution-queue.repository.js";
import { usd } from "../../units/index.js";
import { cancelledRecordOutcome } from "../cancelled-run.js";
import { overdueOf } from "../queued-wait.js";
import type { QueuedRootEnd } from "../queued-root-end.js";
import type { RootWorkerParts } from "./root-worker-parts.js";

/** The end of a row that has no record to say why. */
const endedUnrecorded = (why: string): QueuedRootEnd => ({
  kind: "ended",
  status: ExecutionRecordStatus.Failed,
  unrecorded: why,
});

/**
 * The end of a claimed root whose workflow this application does not have (#1609): `failed`, once it has waited for a worker that has
 * it as long as a payload nobody can open does (`unknownCodecWait`). `undefined` until then, and for a root that has begun: its
 * record is not `queued`, so it is not a root nobody could run.
 */
export async function endOfUnknownWorkflow(
  { records, clock, codec }: Pick<RootWorkerParts, "records" | "clock" | "codec">,
  row: QueuedRootExecution,
): Promise<QueuedRootEnd | undefined> {
  const waitedMs = overdueOf(row, clock, codec);
  if (waitedMs === undefined) return undefined;
  const why = `no worker of this application has the workflow ${row.workflow}: it waited ${String(Math.round(waitedMs / 1000))} s for one`;
  const record = await records.findByTenantIdAndRunId(row.tenantId, row.executionId);
  if (record === undefined) return endedUnrecorded(why);
  const failed = {
    ...cancelledRecordOutcome([], usd(0)),
    status: "failed",
    stopReason: why,
  } as const;
  const { Queued, Failed } = ExecutionRecordStatus;
  return (await records.completeIfStatus(record.id, Queued, failed, { reason: why }))
    ? { kind: "ended", status: Failed }
    : undefined;
}
