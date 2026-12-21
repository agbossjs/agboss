import type { CanaryLedger, ErasureStores, Subject } from "./erasure-data.js";
import { queuedRoot } from "./queued-root.js";

/**
 * A root waiting in the durable queue (#1614), and one with a business key: the first is deleted by an erasure, the second kept as
 * a tombstone with its payload gone.
 */
export async function plantRootQueue(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  const queue = stores.rootQueue;
  if (queue === undefined) return;
  const { tenantId, ownerId, threadId, rootExecutionId } = subject;
  const keyed = `${rootExecutionId}-keyed`;
  await queue.enqueue(
    queuedRoot(rootExecutionId, {
      tenantId,
      ownerId,
      threadId,
      payload: JSON.stringify({ input: ledger.of(subject, "rootQueue.payload") }),
    }),
  );
  await queue.enqueue(
    queuedRoot(keyed, {
      tenantId,
      ownerId,
      threadId,
      payload: JSON.stringify({ input: ledger.of(subject, "rootQueue.keyedPayload") }),
      idempotencyKeyDigest: `digest-${keyed}`,
      fingerprint: `fingerprint-${keyed}`,
    }),
  );
}
