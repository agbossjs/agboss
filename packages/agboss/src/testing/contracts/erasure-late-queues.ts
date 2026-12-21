import type { LateWriter } from "./erasure-late.js";
import { queuedChild } from "./queued-child.js";
import { queuedRoot } from "./queued-root.js";

/**
 * The queues' writers of the erasure contract's fault cases (#1472, #1614): a child queued, and a root queued, after their tree
 * was erased — the tree's terminal fence refuses both, whatever the store.
 */
export const QUEUE_LATE_WRITERS: readonly LateWriter[] = [
  {
    name: "a queued child",
    run: (w) =>
      w.stores.childQueue?.saveIfAbsent(
        queuedChild("child-late", {
          tenantId: w.subject.tenantId,
          rootExecutionId: w.subject.rootExecutionId,
          parentExecutionId: w.subject.rootExecutionId,
          run: JSON.stringify({ input: w.ledger.of(w.subject, "childQueue.run") }),
        }),
      ) ?? Promise.resolve(),
  },
  {
    name: "a root queued late (the root queue's enqueue)",
    run: (w) =>
      w.stores.rootQueue?.enqueue(
        queuedRoot(w.subject.rootExecutionId, {
          tenantId: w.subject.tenantId,
          ownerId: w.subject.ownerId,
          threadId: w.subject.threadId,
          payload: JSON.stringify({ input: w.ledger.of(w.subject, "rootQueue.payload") }),
        }),
      ) ?? Promise.resolve(),
  },
];
