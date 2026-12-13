import type { CanaryLedger, ErasureStores, Subject } from "./erasure-data.js";
import { actorOf } from "./erasure-plant-records.js";

/**
 * An operator's pending directive (#1529), after the thread's records — a live thread has its status history
 * when it is steered: its instruction is free text on the fence row, its actor in the status history.
 */
export async function plantSteer(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  const { tenantId, ownerId, threadId, rootExecutionId } = subject;
  await stores.leases.recordSteer(
    { tenantId, rootExecutionId },
    {
      steer: {
        steerId: `steer-${rootExecutionId}`,
        maskedInstruction: ledger.of(subject, "leases.pendingSteer"),
        sealedInstruction: ledger.of(subject, "leases.pendingSteer.sealed"),
        createdAt: "2026-01-05T09:00:00.000Z",
      },
      ownerId,
      transition: {
        tenantId,
        threadId,
        actor: actorOf(tenantId, "x"),
        reason: `steer steer-${rootExecutionId}`,
      },
    },
  );
}
