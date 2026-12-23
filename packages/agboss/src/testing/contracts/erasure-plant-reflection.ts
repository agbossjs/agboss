import type { CanaryLedger, ErasureStores, Subject } from "./erasure-data.js";
import { deltaOf, sampleOf } from "./reflection-rollup-data.js";

/**
 * The reflection rollups (#1664): a bucket of the subject's tenant (counters and names, no person's data), and a sample of the
 * subject's run whose structural summary and sealed preview carry the canaries an erasure by tenant, owner, thread or root
 * must remove.
 */
export async function plantReflection(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  const rollups = stores.reflectionRollups;
  if (rollups === undefined) return;
  const { tenantId, ownerId, threadId, rootExecutionId } = subject;
  await rollups.recordRunDelta(
    deltaOf({ tenantId, workflow: `workflow-${ownerId}` }),
    sampleOf(`anomaly-${rootExecutionId}`, 0, {
      tenantId,
      ownerId,
      threadId,
      executionId: rootExecutionId,
      workflow: `workflow-${ownerId}`,
      structuralSummaryJson: JSON.stringify({ trace: ledger.of(subject, "reflection.summary") }),
      maskedPreviewPayload: ledger.of(subject, "reflection.preview"),
    }),
  );
}
