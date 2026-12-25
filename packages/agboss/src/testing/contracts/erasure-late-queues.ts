import type { LateWriter, Writer } from "./erasure-late.js";
import { queuedChild } from "./queued-child.js";
import { queuedRoot } from "./queued-root.js";
import { claimOf, recordFeedbackSample, recordSample, sampleOf } from "./reflection-rollup-data.js";

/**
 * The queues' writers of the erasure contract's fault cases (#1472, #1614): a child queued, and a root queued, after their tree
 * was erased, and a reflection rollup written for it (#1664) — the tree's terminal fence refuses them all, whatever the store.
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
  {
    name: "a shadow of its input (#1665), under an id of its own",
    run: (w) =>
      w.stores.rootQueue?.enqueue(
        queuedRoot(`shadow-of-${w.subject.rootExecutionId}`, {
          tenantId: w.subject.tenantId,
          ownerId: w.subject.ownerId,
          threadId: w.subject.threadId,
          payload: JSON.stringify({ input: w.ledger.of(w.subject, "rootQueue.shadowPayload") }),
          isShadowDryRun: true,
          sourceExecutionId: w.subject.rootExecutionId,
        }),
      ) ?? Promise.resolve(),
  },
  {
    name: "a reflection rollup's run delta and its sample (the rollup store's recordRunDelta)",
    run: (w) =>
      w.stores.reflectionRollups === undefined
        ? Promise.resolve()
        : recordSample(
            w.stores.reflectionRollups,
            sampleOf("late-run", 0, {
              tenantId: w.subject.tenantId,
              ownerId: w.subject.ownerId,
              threadId: w.subject.threadId,
              executionId: w.subject.rootExecutionId,
              structuralSummaryJson: JSON.stringify({
                trace: w.ledger.of(w.subject, "reflection.summary"),
              }),
              maskedPreviewPayload: w.ledger.of(w.subject, "reflection.preview"),
            }),
          ),
  },
  {
    name: "a reflection rollup's feedback delta and its sample (the rollup store's recordFeedbackDelta)",
    run: (w) =>
      w.stores.reflectionRollups === undefined
        ? Promise.resolve()
        : recordFeedbackSample(
            w.stores.reflectionRollups,
            sampleOf("late-feedback", 0, {
              tenantId: w.subject.tenantId,
              ownerId: w.subject.ownerId,
              threadId: w.subject.threadId,
              executionId: w.subject.rootExecutionId,
              bucketKind: "negative-feedback",
              structuralSummaryJson: JSON.stringify({
                trace: w.ledger.of(w.subject, "reflection.lateSummary"),
              }),
              maskedPreviewPayload: w.ledger.of(w.subject, "reflection.latePreview"),
            }),
          ),
  },
  {
    name: "the claim of a judge that would score the run (the rollup store's claimScore)",
    run: async (w: Writer): Promise<void> => {
      const { tenantId, ownerId, threadId, rootExecutionId } = w.subject;
      const judgeHash = w.ledger.of(w.subject, "reflection.lateScore");
      await w.stores.reflectionRollups?.claimScore(
        claimOf({ tenantId, ownerId, threadId, rootExecutionId, judgeHash }),
      );
    },
  },
];
