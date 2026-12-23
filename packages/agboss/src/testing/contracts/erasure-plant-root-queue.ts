import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import { SUBJECTS, type CanaryLedger, type ErasureStores, type Subject } from "./erasure-data.js";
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
  // a claim under a fair strategy leaves the tenant's virtual time in the queue's state (#1616): the oldest root of the one tenant
  // (every other tenant of the plan excluded) is claimed, so the time left is the subject's tenant's
  const fair = `${rootExecutionId}-fair`;
  await queue.enqueue(
    queuedRoot(fair, {
      tenantId,
      ownerId,
      threadId,
      queuedAt: new Date(0),
      payload: JSON.stringify({ input: ledger.of(subject, "rootQueue.fairPayload") }),
    }),
  );
  await queue.claimNextQueued(undefined, undefined, {
    strategy: QueueBalancingStrategy.TenantRoundRobin,
    excludeTenantIds: SUBJECTS.map((one) => one.tenantId).filter((one) => one !== tenantId),
  });
}
