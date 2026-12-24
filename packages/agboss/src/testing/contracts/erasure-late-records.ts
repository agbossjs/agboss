import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../../infrastructure/execution-record.repository.js";
import { usd } from "../../units/index.js";
import type { ErasureStores } from "./erasure-data.js";
import type { Writer } from "./erasure-late.js";

/**
 * The record store's writers that an erased tree refuses by name (#1614, #1471): an ingress, a worker or a direct start frozen
 * when the erasure of its tree runs, thawing after it — the thread created for the tree, its record, the summary it wrote of
 * the thread before its first step, the build stamp. The tree's terminal `erased_at` refuses each of them in its own
 * transaction, with `ExecutionError.Erased`: the app tells an erased root from a failure by it.
 */

/** What such a writer has: no lease — an ingress holds none. */
export type ThawedWriter = Omit<Writer, "lease">;

/** One write an erased tree refuses. */
export interface RefusedWriter {
  readonly name: string;
  /** The store it writes to, the one the erasure's second phase erases; `undefined` when the set has none. */
  readonly storeOf: (stores: ErasureStores) => object | undefined;
  /** Puts there what the write needs — no late write itself, so a failure of it is the case's — and gives the write. */
  readonly writeOf: (writer: ThawedWriter) => Promise<() => Promise<unknown>>;
}

/** A thawed writer and the record store it has. */
type RecordWriter = ThawedWriter & { readonly records: ExecutionRecordRepository };

const ofRecords = (
  name: string,
  writeOf: (writer: RecordWriter) => Promise<() => Promise<unknown>>,
): RefusedWriter => ({
  name,
  storeOf: ({ records }) => records,
  writeOf: (writer) => {
    const { records } = writer.stores;
    if (records === undefined) throw new Error("the set has no record store");
    return writeOf({ ...writer, records });
  },
});

/** A record on the subject's thread, by default the erased tree's own, its task a canary. */
const recordOf = (w: RecordWriter, status: ExecutionRecordStatus, ofTree?: string) => ({
  runId: ofTree ?? w.subject.rootExecutionId,
  threadId: w.subject.threadId,
  tenantId: w.subject.tenantId,
  workflow: "desk-workflow",
  task: ofTree === undefined ? w.ledger.of(w.subject, "records.late") : "",
  replyWith: "",
  status,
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

/** The subject's thread, opened again: a new thread of the owner is no late write, what the erased tree writes on it is. */
const threadOf = (w: RecordWriter): Promise<string> =>
  w.records.createThread({
    workflow: "desk-workflow",
    tenantId: w.subject.tenantId,
    ownerId: w.subject.ownerId,
    threadId: w.subject.threadId,
  });

export const REFUSED_RECORD_WRITERS: readonly RefusedWriter[] = [
  ofRecords("a thread created for the erased tree (createThread with its rootExecutionId)", (w) =>
    Promise.resolve(() =>
      w.records.createThread({
        workflow: "desk-workflow",
        tenantId: w.subject.tenantId,
        ownerId: w.subject.ownerId,
        threadId: w.ledger.of(w.subject, "records.thread"),
        rootExecutionId: w.subject.rootExecutionId,
      }),
    ),
  ),
  ofRecords(
    "a queued root's record (appendIfRunAbsent), on a thread its owner opened again",
    async (w) => {
      await threadOf(w);
      return () => w.records.appendIfRunAbsent(recordOf(w, ExecutionRecordStatus.Queued));
    },
  ),
  ofRecords("a started root's record (append), on a thread its owner opened again", async (w) => {
    await threadOf(w);
    return () => w.records.append(recordOf(w, ExecutionRecordStatus.Running));
  }),
  ofRecords(
    "a summary the erased tree wrote of its thread (addSummary with its rootExecutionId), the summarised record there",
    async (w) => {
      await threadOf(w);
      const { rootExecutionId, tenantId, threadId } = w.subject;
      const status = ExecutionRecordStatus.Answered;
      const { id } = await w.records.append(recordOf(w, status, `${rootExecutionId}-other`));
      return () =>
        w.records.addSummary({
          ...{ tenantId, threadId, rootExecutionId },
          workflow: "desk-workflow",
          memory: "desk-memory",
          fromTurnId: id,
          toTurnId: id,
          turns: 1,
          text: w.ledger.of(w.subject, "records.lateSummary"),
          costUsd: usd(0),
        });
    },
  ),
  ofRecords("a build stamp of the erased tree (stampExecution)", (w) =>
    Promise.resolve(() =>
      w.records.builds.stampExecution({
        tenantId: w.subject.tenantId,
        rootExecutionId: w.subject.rootExecutionId,
        application: "desk-application",
        build: { buildId: "build-late", snapshotHash: "snapshot-late", buildSequence: 1 },
        unattestedReason: w.ledger.of(w.subject, "records.stamp"),
      }),
    ),
  ),
];
