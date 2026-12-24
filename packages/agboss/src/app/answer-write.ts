import { definedOf } from "../infrastructure/clock.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import {
  logPauseAnswer,
  PauseResolution,
  type PauseAnswer,
  type PauseRecord,
} from "../infrastructure/pause-record.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { PauseAnswerLog } from "../infrastructure/pause-answer-log.js";
import type { PauseRecipients } from "../infrastructure/pause-notices.js";
import { seenOf } from "../infrastructure/pause-seen.js";

/**
 * What the store is asked to record of an answer (#267, #1492): a person's reply or a channel's own decision is one
 * compare-and-set over the pause as its permit was asked (`seenOf`); the answer a channel's `poll()` found is another, fenced
 * by the token of the poll's claim too, so of a webhook's reply and a poll's answer exactly one records.
 */
export interface AnswerWrite {
  readonly pause: PauseRecord;
  readonly answer: PauseAnswer;
  readonly at: Date;
  readonly recipients: PauseRecipients;
  readonly source: PauseResolution;
  /** The token of the poll's claim; required for `DecidedOnPoll`. */
  readonly claimToken?: string | undefined;
  /** Whether the workers continue the tree (`app.enqueueResume`), so the store tells them (#1614). */
  readonly isForWorkers?: boolean | undefined;
}

/** Records the answer on its pause: the record, or `undefined` when the pause is no longer the one it was asked over. */
export function recordedOnStore(
  pauses: Pick<
    PausedExecutionRepository,
    "resolveByTenantIdAndPauseId" | "resolveOnPollByTenantIdAndPauseId"
  >,
  { pause, answer, at, recipients, source, claimToken, isForWorkers }: AnswerWrite,
): Promise<PauseRecord | undefined> {
  const { tenantId, pauseId } = pause;
  // the pause the permit was asked over: an in-place change since makes the permit stale
  const seen = seenOf(pause);
  if (source === PauseResolution.DecidedOnPoll)
    return pauses.resolveOnPollByTenantIdAndPauseId(
      tenantId,
      pauseId,
      answer,
      at,
      recipients,
      definedOf(claimToken, "a poll's answer is recorded under its claim"),
      // who the channel verified gave it (#1520): the store keeps it on the pause's actor-indexed rows
      answer.actor,
      seen,
    );
  return pauses.resolveByTenantIdAndPauseId(
    tenantId,
    pauseId,
    answer,
    at,
    recipients,
    seen,
    isForWorkers,
  );
}

/**
 * Writes the entry of a recorded answer into the answer log. The answer counts already, so a write that fails is told and never
 * fails the call: the person would be told that their answer was not taken. The retention writes a missing entry before it
 * removes the pause (`pause-log-repair.ts`).
 */
export async function answerLogged(
  { answers, log }: { readonly answers: PauseAnswerLog; readonly log: Pick<FrameworkLog, "warn"> },
  pause: PauseRecord,
  source: PauseResolution,
): Promise<void> {
  try {
    await logPauseAnswer(answers, pause, source);
  } catch (error) {
    log.warn(
      "pause.answer-log-failed",
      `the answer of execution ${pause.rootExecutionId} is recorded, but its entry in the answer log was not written (${error instanceof Error ? error.name : typeof error}): the retention writes it before it removes the pause`,
      { executionId: pause.rootExecutionId, tenantId: pause.tenantId },
    );
  }
}
