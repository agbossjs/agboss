import { emptyCheckpoint } from "../../langchain-adapter/checkpoints.js";
import { usd } from "../../units/index.js";
import type { ExecutionLease } from "../../infrastructure/execution-lease.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { PauseKind } from "../../infrastructure/pause-record.js";
import { PauseStatus } from "../../infrastructure/paused-execution.repository.js";
import { newMessage, REPLY } from "./a2a-direct-message-data.js";
import { effectKeyForTesting } from "./effect-key.js";
import { CanaryLedger, type ErasureStores, type Subject } from "./erasure-data.js";
import { keyOf } from "./fenced-effect-data.js";
import { recordOf } from "./execution-history-data.js";
import { pauseOf } from "./paused-execution-data.js";
import { streamDelta } from "./execution-stream-data.js";
import { queuedChild } from "./queued-child.js";

/**
 * The writers of the erasure contract's fault cases (#1472, #1453 decisions 25 and 46): an instance frozen inside a write of
 * each payload-writing store when the erasure of its tree runs. It thaws after the erasure has completed and finishes its
 * write with the lease and the keys it held — and what it writes must be in no raw row: the terminal `erased_at` fence of its
 * tree refuses it, whatever the store (a fenced effect and an undo's, an outbound call's completion and failure, a direct A2A
 * reply, a checkpoint, a record, a history row, a pause, a queued child).
 */

/** What a thawing writer has: the stores, its tree, the lease it held, and its own canaries. */
export interface Writer {
  readonly stores: ErasureStores;
  readonly subject: Subject;
  readonly lease: ExecutionLease;
  readonly ledger: CanaryLedger;
}

/** One frozen write: its name, and what it does when it thaws. A refusal (a throw) is the right answer. */
export interface LateWriter {
  readonly name: string;
  readonly run: (writer: Writer) => Promise<unknown>;
}

const scoped = ({ subject }: Writer) => ({
  ownerId: subject.ownerId,
  threadId: subject.threadId,
  rootExecutionId: subject.rootExecutionId,
});

/** The tree's own checkpoint config. */
const configOf = (subject: Subject, checkpointId: string) => ({
  configurable: {
    thread_id: subject.rootExecutionId,
    checkpoint_ns: "",
    tenant_id: subject.tenantId,
    root_execution_id: subject.rootExecutionId,
    checkpoint_id: checkpointId,
  },
});

export const LATE_WRITERS: readonly LateWriter[] = [
  {
    name: "a fenced effect",
    run: (w) =>
      w.stores.fencedEffects?.runOnce(
        effectKeyForTesting(
          keyOf(w.lease, "late", `${w.subject.rootExecutionId}:late:1`),
          scoped(w),
        ),
        () => ({ receipt: w.ledger.of(w.subject, "fencedEffects.result") }),
      ) ?? Promise.resolve(),
  },
  {
    name: "a fenced effect of an undo (isCompensation)",
    run: (w) =>
      w.stores.fencedEffects?.runOnce(
        effectKeyForTesting(keyOf(w.lease, "undo", `${w.subject.rootExecutionId}:undo:1`), {
          ...scoped(w),
          isCompensation: true,
        }),
        () => ({ receipt: w.ledger.of(w.subject, "fencedEffects.undo") }),
      ) ?? Promise.resolve(),
  },
  {
    name: "an outbound call's completion",
    run: (w) =>
      w.stores.outboundCalls?.markCompleted(
        effectKeyForTesting(keyOf(w.lease, "open-done"), scoped(w)),
        "owner-1",
        JSON.stringify({ receipt: w.ledger.of(w.subject, "outboundCalls.result") }),
        null,
      ) ?? Promise.resolve(),
  },
  {
    name: "an outbound call's failure",
    run: (w) =>
      w.stores.outboundCalls?.markFailed(
        effectKeyForTesting(keyOf(w.lease, "open-failed"), scoped(w)),
        "owner-1",
        {
          name: "Error",
          code: "declined",
          message: w.ledger.of(w.subject, "outboundCalls.failure"),
        },
        null,
      ) ?? Promise.resolve(),
  },
  {
    name: "a direct A2A message's reply",
    run: (w: Writer): Promise<unknown> => {
      const message = newMessage(`direct-open-${w.subject.tenantId}-${w.subject.ownerId}`, {
        tenantId: w.subject.tenantId,
        ownerId: w.subject.ownerId,
      });
      return (
        w.stores.a2aDirectMessages?.completeIfInFlight(
          message,
          message.attemptId,
          {
            ...REPLY,
            output: { text: w.ledger.of(w.subject, "a2aDirectMessages.reply") },
            spentUsd: usd(0.01),
          },
          message.createdAt,
        ) ?? Promise.resolve()
      );
    },
  },
  {
    name: "a checkpoint of the loop (put)",
    run: (w) =>
      w.stores.checkpointer?.put(
        configOf(w.subject, "late-checkpoint"),
        {
          ...emptyCheckpoint(),
          id: "late-checkpoint",
          channel_values: { messages: [w.ledger.of(w.subject, "checkpointer.checkpoint")] },
          channel_versions: { messages: 1 },
        },
        { source: "loop", step: 2, parents: {} },
        { messages: 1 },
      ) ?? Promise.resolve(),
  },
  {
    name: "a checkpoint's writes (putWrites)",
    run: (w) =>
      w.stores.checkpointer?.putWrites(
        configOf(w.subject, `checkpoint-${w.subject.rootExecutionId}`),
        [["messages", w.ledger.of(w.subject, "checkpointer.write")]],
        "late-task",
      ) ?? Promise.resolve(),
  },
  {
    name: "a turn of the record store",
    run: (w) =>
      w.stores.records?.append({
        runId: w.subject.rootExecutionId,
        threadId: w.subject.threadId,
        tenantId: w.subject.tenantId,
        workflow: "desk-workflow",
        task: w.ledger.of(w.subject, "records.task"),
        replyWith: "",
        status: ExecutionRecordStatus.Answered,
        stopReason: "",
        route: [],
        steps: [],
        costUsd: usd(0),
        promptVersion: "p1",
        modelVersion: "m1",
        replayOf: null,
        configVersion: "1.0.0",
        configHash: "hash",
      }) ?? Promise.resolve(),
  },
  {
    name: "a history row",
    run: (w) =>
      w.stores.executionHistory?.save(
        recordOf(`${w.subject.rootExecutionId}-late`, {
          tenantId: w.subject.tenantId,
          threadId: w.subject.threadId,
          rootExecutionId: w.subject.rootExecutionId,
          input: { text: w.ledger.of(w.subject, "executionHistory.record") },
        }),
      ) ?? Promise.resolve(),
  },
  {
    name: "a pause",
    run: (w) =>
      w.stores.pausedExecutions?.findOrCreateByStepKey({
        ...pauseOf("pause-late", `${w.subject.rootExecutionId}:late-agent:1:call-1`),
        tenantId: w.subject.tenantId,
        threadId: w.subject.threadId,
        rootExecutionId: w.subject.rootExecutionId,
        executionId: w.subject.rootExecutionId,
        kind: PauseKind.Approval,
        status: PauseStatus.Pending,
        input: { text: w.ledger.of(w.subject, "pausedExecutions.pause") },
      }) ?? Promise.resolve(),
  },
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
  {
    name: "a key of the tree's shared state",
    run: (w) =>
      w.stores.executionTrees?.saveIfAbsentInTree(
        { tenantId: w.subject.tenantId, rootExecutionId: w.subject.rootExecutionId },
        "late",
        { note: w.ledger.of(w.subject, "executionTrees.value") },
      ) ?? Promise.resolve(),
  },
];
