import { InterruptMode } from "../../app/interrupt-types.js";
import { usd } from "../../units/index.js";
import { ExecutionSteerStatus } from "../../infrastructure/execution-history-types.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { A2ATaskState } from "../../infrastructure/a2a-task.repository.js";
import { newMessage, REPLY } from "./a2a-direct-message-data.js";
import { COMPLETED, messageKeyOf, newTask, saved } from "./a2a-task-data.js";
import { feedbackOf, recordOf } from "./execution-history-data.js";
import { answerOf } from "./pause-answer-data.js";
import { actorOf } from "./erasure-plant-records.js";
import { CanaryLedger, type ErasureStores, type Subject } from "./erasure-data.js";
import { queuedChild } from "./queued-child.js";
import { fileOf } from "./file-contract-support.js";
import { streamDelta } from "./execution-stream-data.js";

/**
 * What the erasure contract plants through the stores of a tree's services (#1472): the lease store's fence row, the tree's
 * keys, the queued child, the mesh request, the A2A task, its message and the direct message, the execution history, the files.
 */

const treeOf = (subject: Subject) => ({
  tenantId: subject.tenantId,
  rootExecutionId: subject.rootExecutionId,
});

/** The tree's claim (with its owner and thread), its first lease, and an external pause with a reason. */
export async function plantLeases(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  const { tenantId, ownerId, threadId, rootExecutionId } = subject;
  await stores.leases.claimExecutionId({
    executionId: rootExecutionId,
    tenantId,
    ownerId,
    threadId,
  });
  await stores.leases.requestPause(treeOf(subject), {
    mode: InterruptMode.AfterStep,
    reason: ledger.of(subject, "leases.pauseReason"),
  });
}

/** One key of the tree's shared state. */
export async function plantTree(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  await stores.executionTrees?.saveIfAbsentInTree(treeOf(subject), "state", {
    note: ledger.of(subject, "executionTrees.value"),
  });
}

/** A child queued and ended with a failure. */
export async function plantChildQueue(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  const queue = stores.childQueue;
  if (queue === undefined) return;
  const child = `child-${subject.tenantId}-${subject.ownerId}`;
  await queue.saveIfAbsent(
    queuedChild(child, {
      tenantId: subject.tenantId,
      rootExecutionId: subject.rootExecutionId,
      parentExecutionId: subject.rootExecutionId,
      run: JSON.stringify({ input: ledger.of(subject, "childQueue.run") }),
    }),
  );
  await queue.claimFirstByStatusQueuedOrderByDepthDesc();
  await queue.completeByTenantIdAndExecutionId(subject.tenantId, child, {
    status: ExecutionRecordStatus.Failed,
    failure: JSON.stringify({ message: ledger.of(subject, "childQueue.failure") }),
  });
}

/** A text delta of the tree's stream: what a model said, as the stream keeps it. */
export async function plantExecutionStream(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  await stores.executionStreams?.appendBatch(
    { ...treeOf(subject), threadId: subject.threadId, ownerId: subject.ownerId },
    [streamDelta(subject, ledger.of(subject, "executionStreams.event"))],
    { maxEventsPerTree: 100 },
  );
}

/** The mesh request's answer. */
async function plantMesh(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  await stores.meshRequests?.saveIfAbsent({
    tenantId: subject.tenantId,
    peer: "peer",
    idempotencyKey: `key-${subject.ownerId}`,
    tool: "tool",
    requestHash: "sha256:x",
    createdAt: "2026-01-05T09:00:00.000Z",
    expiresAt: "2026-01-06T09:00:00.000Z",
    attemptId: "attempt",
    lockedUntil: "2026-01-05T09:00:30.000Z",
    response: { text: ledger.of(subject, "meshRequests.response") },
  });
}

/** The A2A task with its status and its message's reply. */
async function plantTask(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  if (stores.a2aTasks === undefined) return;
  const { tenantId, ownerId, threadId } = subject;
  const task = newTask(`task-${tenantId}-${ownerId}`, {
    tenantId,
    ownerId,
    contextId: threadId,
    status: {
      ...COMPLETED,
      state: A2ATaskState.Completed,
      output: { text: ledger.of(subject, "a2aTasks.status") },
    },
  });
  await saved(stores.a2aTasks, task);
  await stores.a2aTasks.saveReplyIfAbsent(messageKeyOf(task), {
    text: ledger.of(subject, "a2aTasks.reply"),
  });
}

/** The direct message with its reply, and one still in flight. */
async function plantDirect(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  const direct = stores.a2aDirectMessages;
  if (direct === undefined) return;
  const { tenantId, ownerId, threadId } = subject;
  const message = newMessage(`direct-${tenantId}-${ownerId}`, {
    tenantId,
    ownerId,
    contextId: threadId,
  });
  await direct.saveIfAbsent(message);
  // one still in flight: what a writer frozen mid-run would complete when it thaws
  await direct.saveIfAbsent(
    newMessage(`direct-open-${tenantId}-${ownerId}`, { tenantId, ownerId, contextId: threadId }),
  );
  await direct.completeIfInFlight(
    message,
    message.attemptId,
    {
      ...REPLY,
      output: { text: ledger.of(subject, "a2aDirectMessages.reply") },
      spentUsd: usd(0.01),
    },
    message.createdAt,
  );
}

/** The mesh request, the A2A task and the direct message of `subject`. */
export async function plantMessages(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  await plantMesh(stores, subject, ledger);
  await plantTask(stores, subject, ledger);
  await plantDirect(stores, subject, ledger);
}

/** The history record, with a feedback entry and an anomaly mark, in a set that has a history store; no canary without one. */
async function plantHistoryRecord(
  history: ErasureStores["executionHistory"],
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  if (history === undefined) return;
  const { tenantId, rootExecutionId } = subject;
  await history.save(
    recordOf(rootExecutionId, {
      tenantId,
      threadId: subject.threadId,
      input: { text: ledger.of(subject, "executionHistory.record") },
      // the approval it embeds names who answered and who was asked: the identity a backend indexes a record by
      pauses: [
        {
          ...answerOf(actorOf(tenantId, "x"), true),
          assignees: [actorOf(tenantId, "x"), actorOf(tenantId, "y")],
        },
      ],
    }),
  );
  // a `save` keeps no feedback or mark of its own: they are written through their own calls
  await history.appendFeedback(
    tenantId,
    rootExecutionId,
    feedbackOf(1, {
      comment: ledger.of(subject, "executionHistory.feedback"),
      tags: [ledger.of(subject, "executionHistory.feedback.tag")],
    }),
  );
  await history.recordSteer(tenantId, rootExecutionId, {
    steerId: `steer-${rootExecutionId}`,
    status: ExecutionSteerStatus.Pending,
    actor: { id: actorOf(tenantId, "x") },
    createdAt: "2026-01-05T09:00:00.000Z",
  });
  await history.markAnomaly(tenantId, rootExecutionId, {
    code: ledger.of(subject, "executionHistory.anomaly"),
    markedAt: "2026-01-05T10:00:00.000Z",
  });
}

/** The finished execution's history record and the tree's file. */
export async function plantHistory(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  await plantHistoryRecord(stores.executionHistory, subject, ledger);
  await stores.a2aFiles?.save(
    fileOf({
      tenantId: subject.tenantId,
      ownerId: subject.rootExecutionId,
      fileId: `${subject.rootExecutionId}.0`,
      text: ledger.of(subject, "a2aFiles.bytes"),
    }),
  );
}
