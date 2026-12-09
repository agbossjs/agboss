import { usd } from "../../units/index.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { PauseKind } from "../../infrastructure/pause-record.js";
import { PauseRespondent } from "../../pause/respondent.js";
import type { WaitingPause } from "../../pause/types.js";
import { PauseNoticeKind } from "../../infrastructure/pause-notices.js";
import {
  PauseStatus,
  type PausedExecutionRepository,
} from "../../infrastructure/paused-execution.repository.js";
import { seenOf } from "../../infrastructure/pause-seen.js";
import { ThreadStatus, StatusTrigger } from "../../turns/index.js";
import { answerOf } from "./pause-answer-data.js";
import { pauseOf, pausedRunOf, RECIPIENTS, NINE } from "./paused-execution-data.js";
import { ACTORS, CanaryLedger, type ErasureStores, type Subject } from "./erasure-data.js";

/**
 * What the erasure contract plants through the record store and the pause store (#1472): a thread with its owner, a turn,
 * a summary, a pause answer and a status change, and a paused run, a pause with its assignee, answer and notices.
 */

/** The id of the actor `which` of `tenantId`: the identity the plan puts in the records that name one. */
export const actorOf = (tenantId: string, which: "x" | "y"): string => {
  const found = ACTORS.find(
    (one) => one.tenantId === tenantId && one.actorId.includes(`~${which}~`),
  );
  if (found === undefined) throw new Error(`the contract has no actor ${which} of ${tenantId}`);
  return found.actorId;
};

/** The thread of `subject` with a turn, a summary, a pause answer and a status change that names an actor. */
export async function plantRecords(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  const records = stores.records;
  if (records === undefined) return;
  const { tenantId, ownerId, threadId, rootExecutionId } = subject;
  await records.createThread({ workflow: "desk-workflow", tenantId, ownerId, threadId });
  await plantTurn(stores, subject, ledger);
  await records.savePauseAnswer(
    tenantId,
    rootExecutionId,
    answerOf(actorOf(tenantId, "x"), true, `${rootExecutionId}:agent:1:call-1`),
  );
}

/** The thread's turn (with the status change that names an actor) and its summary. */
async function plantTurn(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  const records = stores.records;
  if (records === undefined) return;
  const { tenantId, threadId, rootExecutionId } = subject;
  const turn = await records.append(
    {
      runId: rootExecutionId,
      threadId,
      tenantId,
      workflow: "desk-workflow",
      task: ledger.of(subject, "records.task"),
      replyWith: ledger.of(subject, "records.replyWith"),
      status: ExecutionRecordStatus.Answered,
      stopReason: ledger.of(subject, "records.stopReason"),
      route: [],
      steps: [{ agent: "desk-agent", content: ledger.of(subject, "records.steps") }],
      costUsd: usd(0.01),
      promptVersion: "p1",
      modelVersion: "m1",
      replayOf: null,
      configVersion: "1.0.0",
      configHash: "hash",
    },
    {
      toStatus: ThreadStatus.Running,
      trigger: StatusTrigger.Start,
      reason: ledger.of(subject, "records.statusReason"),
      actor: actorOf(tenantId, "x"),
    },
  );
  await records.addSummary({
    tenantId,
    threadId,
    workflow: "desk-workflow",
    memory: "desk-memory",
    fromTurnId: turn.id,
    toTurnId: turn.id,
    turns: 1,
    text: ledger.of(subject, "records.summary"),
    costUsd: usd(0.001),
  });
}

/** The paused run, the pause (assigned to two actors, answered by one), and the notices of `subject`. */
export async function plantPauses(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  const pauses = stores.pausedExecutions;
  if (pauses === undefined) return;
  const { tenantId, threadId, rootExecutionId } = subject;
  const run = pausedRunOf(threadId, rootExecutionId);
  await pauses.save({
    ...run,
    run: {
      ...run.run,
      tenantId,
      startInput: { text: ledger.of(subject, "pausedExecutions.run") },
      // the run that waits names its pause's assignees: the identity a backend indexes a paused run by
      pending: [pendingOf(subject, ledger)],
    },
  });
  await plantPause(stores, subject, ledger);
}

/** The pause a paused run waits for, assigned to two actors (what the run's `pending` carries). */
const pendingOf = (subject: Subject, ledger: CanaryLedger): WaitingPause => ({
  pauseId: `pause-${subject.tenantId}-${subject.ownerId}`,
  kind: PauseKind.Approval,
  respondent: PauseRespondent.Delegate,
  step: "clerk-agent",
  target: "refund-tool-approval",
  channel: "refund-approval-channel",
  input: { text: ledger.of(subject, "pausedExecutions.run.pending") },
  toolCall: { callId: "call-1", tool: "charge", summary: "charge" },
  assignees: [actorOf(subject.tenantId, "x"), actorOf(subject.tenantId, "y")],
  trail: [
    {
      action: "opened",
      at: new Date("2026-01-05T09:00:00.000Z"),
      target: "refund-tool-approval",
      channel: "refund-approval-channel",
    },
  ],
  childExecutionId: undefined,
  itemIndex: undefined,
});

/** The pause (assigned to two actors, answered by one) and its notices. */
async function plantPause(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  const pauses = stores.pausedExecutions;
  if (pauses === undefined) return;
  const { tenantId, threadId, rootExecutionId } = subject;
  const pauseId = `pause-${tenantId}-${subject.ownerId}`;
  await pauses.findOrCreateByStepKey({
    ...pauseOf(pauseId, `${rootExecutionId}:clerk-agent:1:call-1`),
    tenantId,
    threadId,
    rootExecutionId,
    executionId: rootExecutionId,
    kind: PauseKind.Approval,
    status: PauseStatus.Pending,
    isSent: false,
    assignees: [actorOf(tenantId, "x"), actorOf(tenantId, "y")],
    input: { text: ledger.of(subject, "pausedExecutions.pause") },
  });
  // the channel's own name for the pause, kept by the write that marks it sent
  await pauses.markSentByTenantIdAndPauseId(
    tenantId,
    pauseId,
    { ...RECIPIENTS, listeners: [ledger.of(subject, "pausedExecutions.recipient")] },
    ledger.of(subject, "pausedExecutions.externalRef"),
  );
  await plantNotices(pauses, subject, pauseId, ledger);
  const found = await pauses.findByTenantIdAndPauseId(tenantId, pauseId);
  if (found === undefined) throw new Error(`the pause of ${pauseId} was not saved`);
  await pauses.decideByTenantIdAndPauseId(
    tenantId,
    pauseId,
    {
      decision: { approved: true, note: ledger.of(subject, "pausedExecutions.answer") },
      actor: { id: actorOf(tenantId, "y") },
    },
    NINE,
    seenOf(found),
  );
}

/** The pause's notices: its opening, and a deadline change that names an actor and a reason. */
async function plantNotices(
  pauses: PausedExecutionRepository,
  subject: Subject,
  pauseId: string,
  ledger: CanaryLedger,
): Promise<void> {
  const { tenantId } = subject;
  const recipients = {
    ...RECIPIENTS,
    listeners: [ledger.of(subject, "pausedExecutions.recipient")],
  };
  await pauses.noticeOnceByTenantIdAndPauseId(
    tenantId,
    pauseId,
    PauseNoticeKind.Opened,
    {},
    NINE,
    recipients,
  );
  await pauses.noticeOnceByTenantIdAndPauseId(
    tenantId,
    pauseId,
    PauseNoticeKind.TimeoutChanged,
    {
      actor: { id: actorOf(tenantId, "x") },
      changeReason: ledger.of(subject, "pausedExecutions.notice"),
    },
    NINE,
    recipients,
  );
}
