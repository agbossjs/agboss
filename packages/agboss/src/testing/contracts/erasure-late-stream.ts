import type { LateWriter } from "./erasure-late.js";
import { streamDelta } from "./execution-stream-data.js";

/** The write of the execution stream (#1613) that a frozen writer sends after its tree was erased. */
export const STREAM_LATE_WRITERS: readonly LateWriter[] = [
  {
    name: "an event of the tree's stream",
    run: (w) =>
      w.stores.executionStreams?.appendBatch(
        {
          tenantId: w.subject.tenantId,
          rootExecutionId: w.subject.rootExecutionId,
          threadId: w.subject.threadId,
          ownerId: w.subject.ownerId,
        },
        [streamDelta(w.subject, w.ledger.of(w.subject, "executionStreams.event"))],
        { maxEventsPerTree: 100 },
      ) ?? Promise.resolve(),
  },
];
