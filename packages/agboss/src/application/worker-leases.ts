import { executionLeasesOf, type ExecutionLeases } from "../app/execution-leases.js";
import { childLossesOnly } from "../app/root-loss-take.js";
import type { TakeoverLimit } from "../app/takeover-limit.js";
import { takeoverNotesIn } from "../app/takeover-reading.js";
import { markedRowsOf } from "../app/waiting-mark.js";
import { leasingOf } from "../infrastructure/contracts.js";
import type { WorkerParts } from "./instance-workers.js";

/** The leases of the instance's lease holders (its child workers), on its leasing (#471). */
export function workerLeasesOf(
  { infrastructure, auditLog: events }: Pick<WorkerParts, "infrastructure" | "auditLog">,
  isWaitMarked: boolean,
  takeoverLimit: TakeoverLimit | undefined,
): ExecutionLeases {
  const { repository, clock } = leasingOf(infrastructure);
  return executionLeasesOf(repository, clock, {
    events,
    onLost: childLossesOnly,
    // #1616: a child that waits for its own remote children leaves its tenant's place to them
    waitingRows: markedRowsOf(isWaitMarked, infrastructure, "childQueue"),
    ...takeoverNotesIn(infrastructure.executionTrees, takeoverLimit),
  });
}
