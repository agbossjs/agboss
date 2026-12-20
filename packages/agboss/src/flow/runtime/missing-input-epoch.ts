import { HOLD_POLICY_ACTOR } from "../../application/hold-policy.js";
import { PauseStatus, type PauseRecord } from "../../infrastructure/pause-record.js";
import type { PauseSeam } from "../../pause/index.js";
import { livePauseOf } from "../../run/waiting-pauses.js";
import { StatusTrigger } from "../../turns/index.js";
import { rootFactsOf, type FrameSpec } from "../context/frame.js";

/**
 * The ask's epoch (#1571, the answers to Q1): which step key the ask for a visit's missing inputs is under. An ask that
 * waits or was answered keeps its key; otherwise the key of the tree's explicit lifts — so an ask that closed
 * unanswered holds the tree again until an operator lifts it, and each lift opens a new pause (a new id: its channel is
 * told again). The epoch is in the ask's key only, never in the step's own.
 */

/** What the epoch is read from: the pause records and the threads' history. */
export type AskEpochSeam = Pick<PauseSeam, "pauses" | "history">;

/** The step key every ask of the visit is under: its first, and `@<lifts>` after it for each new epoch. */
const askKeyOf = (frame: FrameSpec): string => `${frame.step.idempotencyKey}:missing-input`;

/** Whether a pause of the ask closed for good without an answer: expired, withdrawn, ended with its tree. */
const isClosedUnanswered = (pause: PauseRecord): boolean =>
  pause.status === PauseStatus.Cancelled
    ? pause.reassignedTo === undefined
    : pause.status !== PauseStatus.Pending && pause.answer === undefined;

/**
 * How many times an operator lifted a hold of the tree — `app.liftHold`, `agboss holds lift`, the control API: the
 * ask's epoch. Only an explicit lift counts (the answers to Q1): the hold policy's own lift is not one. No cap.
 */
async function liftsOf(ask: AskEpochSeam, tenantId: string, threadId: string): Promise<number> {
  const history = await ask.history?.statusHistory(tenantId, threadId);
  return (
    history?.filter(
      (row) => row.trigger === StatusTrigger.LiftHold && row.actor !== HOLD_POLICY_ACTOR,
    ).length ?? 0
  );
}

/**
 * The step key of the visit's ask: a pause of it that is open or answered (its chain followed, #946) keeps its key, so
 * a takeover, a resume or a lift never asks again while one waits or was answered. With none, the key of the tree's
 * lift epoch: before any lift the first key — an expired ask found there holds the tree again — and after each lift
 * a new one, so the visit asks afresh (#1571, the answers to Q1: the epoch is in the ask's key only, never the step's).
 */
export async function askKeyFor(frame: FrameSpec, ask: AskEpochSeam): Promise<string> {
  const base = askKeyOf(frame);
  const { tenantId } = frame.execution.tenant;
  const root = rootFactsOf(frame.execution);
  const records = await ask.pauses.findAllByTenantIdAndRootExecutionId(tenantId, root.executionId);
  const byId = new Map(records.map((record) => [record.pauseId, record]));
  const live = records.find(
    (record) =>
      (record.stepKey === base || record.stepKey.startsWith(`${base}@`)) &&
      !isClosedUnanswered(livePauseOf(byId, record.pauseId) ?? record),
  );
  if (live !== undefined) return live.stepKey;
  const lifts = await liftsOf(ask, tenantId, root.threadId);
  return lifts === 0 ? base : `${base}@${String(lifts)}`;
}
