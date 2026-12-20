import { CanaryLedger, type ErasureStores, type Subject } from "./erasure-data.js";
import { streamDelta } from "./execution-stream-data.js";

/** A text delta of the tree's stream: what a model said, as the stream keeps it. */
export async function plantExecutionStream(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  await stores.executionStreams?.appendBatch(
    {
      tenantId: subject.tenantId,
      rootExecutionId: subject.rootExecutionId,
      threadId: subject.threadId,
      ownerId: subject.ownerId,
    },
    [streamDelta(subject, ledger.of(subject, "executionStreams.event"))],
    { maxEventsPerTree: 100 },
  );
}
