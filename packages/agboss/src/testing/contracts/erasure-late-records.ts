import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../../infrastructure/execution-record.repository.js";
import { usd } from "../../units/index.js";
import type { Writer } from "./erasure-late.js";

/**
 * The record store's writers of a queued root (#1614, review 0.1.4 I-3): its ingress or its worker frozen around the queue's
 * commit when the erasure of its tree runs, thawing after it — the thread created for the tree, the `queued` record, the build
 * stamp. The tree's terminal `erased_at` refuses each of them in its own transaction, with `ExecutionError.Erased`: the app
 * tells an erased root from a failure by it.
 */

/** What such a writer has: no lease — an ingress holds none. */
export type RecordWriter = Omit<Writer, "lease" | "stores"> & {
  readonly records: ExecutionRecordRepository;
};

/** One write an erased tree refuses. */
export interface RefusedWriter {
  readonly name: string;
  /** What is there before the write, and is no late write itself: a failure of it is the case's. */
  readonly prepare?: (writer: RecordWriter) => Promise<unknown>;
  readonly run: (writer: RecordWriter) => Promise<unknown>;
}

/** The erased tree's `queued` record, its task a canary. */
const queuedRecordOf = (w: RecordWriter) => ({
  runId: w.subject.rootExecutionId,
  threadId: w.subject.threadId,
  tenantId: w.subject.tenantId,
  workflow: "desk-workflow",
  task: w.ledger.of(w.subject, "records.queued"),
  replyWith: "",
  status: ExecutionRecordStatus.Queued,
  stopReason: "",
  route: [],
  steps: [],
  costUsd: usd(0),
  promptVersion: "p1",
  modelVersion: "m1",
  replayOf: null,
  configVersion: "1.0.0",
  configHash: "hash",
});

export const REFUSED_WRITERS: readonly RefusedWriter[] = [
  {
    name: "a thread created for the erased tree (createThread with its rootExecutionId)",
    run: (w) =>
      w.records.createThread({
        workflow: "desk-workflow",
        tenantId: w.subject.tenantId,
        ownerId: w.subject.ownerId,
        threadId: w.ledger.of(w.subject, "records.thread"),
        rootExecutionId: w.subject.rootExecutionId,
      }),
  },
  {
    name: "a queued root's record (appendIfRunAbsent), on a thread its owner opened again",
    // a new thread of the owner after the erasure is no late write: the erased tree's record on it is
    prepare: (w) =>
      w.records.createThread({
        workflow: "desk-workflow",
        tenantId: w.subject.tenantId,
        ownerId: w.subject.ownerId,
        threadId: w.subject.threadId,
      }),
    run: (w) => w.records.appendIfRunAbsent(queuedRecordOf(w)),
  },
  {
    name: "a build stamp of the erased tree (stampExecution)",
    run: (w) =>
      w.records.builds.stampExecution({
        tenantId: w.subject.tenantId,
        rootExecutionId: w.subject.rootExecutionId,
        application: "desk-application",
        build: { buildId: "build-late", snapshotHash: "snapshot-late", buildSequence: 1 },
        unattestedReason: w.ledger.of(w.subject, "records.stamp"),
      }),
  },
];
