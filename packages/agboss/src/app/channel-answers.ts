import { ConfigError } from "../core/error-families/config-errors.js";
import { ValidationError } from "../core/error-families/effect-errors.js";
import { LimitError } from "../core/error-families/limit-errors.js";
import { PauseError } from "../core/error-families/pause-errors.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { PauseClosedReason } from "../infrastructure/pause-record.js";
import { isNotNow, isPersonRefused, isReplyRefused } from "./answer-verdict.js";
import { minutes, type Milliseconds } from "../units/index.js";
import { channelSeamOf } from "./channel-seam.js";

/**
 * How a channel transport acknowledges an inbound answer at once (#1614): it records it with `app.enqueueResume` and answers
 * the vendor. Recorded, or refused for good, is a 2xx; anything else a 5xx, so the vendor delivers it again — an answer is
 * recorded once however often it is delivered. Whether anybody continues it is checked when the listener starts.
 */

/** Why the core refused an answer: for good, but for `NotPossibleNow` (`mayPass`). */
export enum ChannelRefusalReason {
  /** The pause is closed: answered (this very answer delivered twice, too), expired, cancelled or reassigned (`closedAs`). */
  Closed = "closed",
  /** The tenant has no such pause (any more). */
  UnknownPause = "unknown-pause",
  /** This person may not answer it: no assignee, or the target's `permitAnswer` said no. The pause waits on. */
  WrongPerson = "wrong-person",
  /** The answer does not fit what the pause asks. The pause waits on. */
  InvalidValue = "invalid-value",
  /** Nobody can read the free text (`expected` says what to write, when known). The pause waits on. */
  NotUnderstood = "not-understood",
  /** An operator or the framework holds the execution: answer again after it is let go. The pause waits on. */
  OnHold = "on-hold",
  /** Reading the text would cross a budget or a deadline of the execution. The pause waits on. */
  LimitReached = "limit-reached",
  /**
   * Nobody could say whether the answer is good: this build has not the pause's channel or may not continue the execution (another
   * build's, in a rolling deployment), or a hook, a directory or an interpreter failed. It says nothing about the person or the
   * answer. Two texts, and neither says that the answer was not taken. With `mayPass`: "We could not check your answer yet. We keep
   * trying for a few minutes and it may still count; you need not answer again." Without it, for any failure that lasted: "We could
   * not confirm your answer. Look at the card before you answer again."
   */
  NotPossibleNow = "not-possible-now",
}

/**
 * A refusal to tell the person about: acknowledged, never delivered again, unless it `mayPass`. It never says who answered, or what:
 * whoever holds a card, a stranger too, reads it.
 */
export interface ChannelRefusal {
  readonly reason: ChannelRefusalReason;
  /** How the pause closed; with `Closed` only. */
  readonly closedAs?: PauseClosedReason;
  /**
   * The same answer may be taken when it is delivered again: tell the person once, and answer the vendor with a `5xx`, never a `2xx`.
   * With `NotPossibleNow` only, and only for `ANSWER_RETRY_FOR` after the answer was given. Absent, no redelivery helps: `2xx`. With `NotPossibleNow` it does not say
   * that the answer was not taken: a store that failed after its write recorded it.
   */
  readonly mayPass?: true;
  /** What a reply must look like, in words for the person; with `NotUnderstood`, when it is known. */
  readonly expected?: string;
}

/** How long after an answer was given a transport may have it delivered again: past it, one that is still not taken is let go. */
export const ANSWER_RETRY_FOR = minutes(5);

/** When a person gave an answer, and how long it may be asked for again. */
export interface ChannelAnswerAge {
  /** When the person answered: the vendor's own time of the event, or when this transport first saw it. The same at every delivery. */
  readonly answeredAt: Date;
  /** The application's now: `app.resolve(Clock).now()`. */
  readonly now: Date;
  /**
   * How long it may be delivered again; default `ANSWER_RETRY_FOR`. A finite time of more than zero, for a vendor that never delivers
   * twice too: give it to `assertTakesChannelAnswers` as well, which refuses any other at the start. Here one throws
   * `ConfigError.Option`, unless the answer was refused for good.
   */
  readonly retryFor?: Milliseconds;
}

/** Whether the answer may still be delivered again; one whose time is no time, or far from now either way, may not. */
const isRetried = ({ answeredAt, now, retryFor = ANSWER_RETRY_FOR }: ChannelAnswerAge): boolean =>
  Math.abs(now.getTime() - answeredAt.getTime()) < retryFor;

/** With no time to try again a failure is acknowledged though nobody recorded the answer; with no end to it, the webhook fails for ever. */
function assertRetryFor(retryFor: Milliseconds | undefined, cause?: unknown): void {
  if (retryFor === undefined || (Number.isFinite(retryFor) && retryFor > 0)) return;
  throw new ConfigError.Option({
    message:
      "[channel.retry-for-invalid] retryFor must be a finite time of more than zero: leave it out for ANSWER_RETRY_FOR, for a vendor that never delivers twice too",
    ...(cause === undefined ? {} : { cause }),
  });
}

const refusedAs = (reason: ChannelRefusalReason): ChannelRefusal => ({ reason });

function pauseRefusalOf(error: unknown): ChannelRefusal | undefined {
  if (error instanceof PauseError.Closed)
    return { reason: ChannelRefusalReason.Closed, closedAs: error.reason };
  // recorded, though this build may not continue the execution (#1925): what a second delivery of it would be told
  if (error instanceof ExecutionError.IncompatibleResume && error.isAnswerRecorded === true)
    return { reason: ChannelRefusalReason.Closed, closedAs: PauseClosedReason.Answered };
  if (error instanceof PauseError.UnknownPause) return refusedAs(ChannelRefusalReason.UnknownPause);
  if (isReplyRefused(error))
    return error.expected === undefined
      ? refusedAs(ChannelRefusalReason.NotUnderstood)
      : { reason: ChannelRefusalReason.NotUnderstood, expected: error.expected };
  if (error instanceof PauseError.ChannelInterpreterMissing)
    return refusedAs(ChannelRefusalReason.NotUnderstood);
  return isWrongPerson(error) ? refusedAs(ChannelRefusalReason.WrongPerson) : undefined;
}

const isWrongPerson = (error: unknown): boolean =>
  isPersonRefused(error) ||
  error instanceof PauseError.WrongRespondent ||
  error instanceof ExecutionError.ThreadOwnerMismatch;

/**
 * Why `findChannelPauses` or `app.enqueueResume` refused an answer, to tell the person once; acknowledge it with a 2xx, but one that
 * `mayPass` with a 5xx: nobody could check the answer now (another build's channel, a hook, a directory or an interpreter that
 * failed), and its redelivery may be taken. `undefined` for every other failure (a store that is down, an instance that stops, a
 * pause changed meanwhile): answer a 5xx and record nothing about the delivery.
 *
 * Neither lasts: once `age` is past `retryFor`, whatever still fails is `not-possible-now` without `mayPass` — acknowledged, and told as
 * an answer nobody could confirm, for it may be recorded —
 * so no answer fails a webhook for ever, and a vendor never switches it off for one pause.
 *
 * **For channel transport packages only.** A pause's message or id is never part of it.
 */
export function channelRefusalOf(
  error: unknown,
  age: ChannelAnswerAge,
): ChannelRefusal | undefined {
  const final = finalRefusalOf(error);
  if (final !== undefined) return final;
  assertRetryFor(age.retryFor, error);
  if (!isRetried(age)) return refusedAs(ChannelRefusalReason.NotPossibleNow);
  return isNotNow(error)
    ? { reason: ChannelRefusalReason.NotPossibleNow, mayPass: true }
    : undefined;
}

/** A refusal no redelivery changes; `undefined` for a failure that says nothing of the person or the answer. */
function finalRefusalOf(error: unknown): ChannelRefusal | undefined {
  if (error instanceof ValidationError.DtoInvalid)
    return refusedAs(ChannelRefusalReason.InvalidValue);
  if (error instanceof ExecutionError.Held || error instanceof ExecutionError.ExternallyPaused)
    return refusedAs(ChannelRefusalReason.OnHold);
  if (error instanceof LimitError) return refusedAs(ChannelRefusalReason.LimitReached);
  return pauseRefusalOf(error);
}

/**
 * Throws `ConfigError.Option` when an answer recorded with `app.enqueueResume` on this instance would never be continued: an
 * instance that only reads its stores, or one whose role runs nothing over pauses in the memory of its own process. A
 * listener calls it before it takes its first request, and never falls back to `app.resume`.
 *
 * It throws too when the application declares a `tenantContext` and the listener does not say whose pauses it looks up
 * (`scope.isTenantNamed`: it was given a tenant, a way to tell one, or every tenant): `findChannelPauses` would refuse each answer.
 * And when `scope.retryFor`, the listener's own time for `channelRefusalOf`, is not a finite one of more than zero.
 *
 * **For channel transport packages only.** It reads how the instance is built, not which workers are alive now.
 */
export function assertTakesChannelAnswers(
  app: object,
  scope: { readonly isTenantNamed: boolean; readonly retryFor?: Milliseconds },
): void {
  assertRetryFor(scope.retryFor);
  const { unansweredWhy, hasTenantContext } = channelSeamOf(app);
  if (unansweredWhy !== undefined)
    throw new ConfigError.Option({
      message: `[channel.answers-not-continued] the channel cannot take answers on this instance: ${unansweredWhy}`,
    });
  if (hasTenantContext && !scope.isTenantNamed)
    throw new ConfigError.Option({
      message:
        "[channel.tenant-not-named] the application declares a tenantContext and the listener names no tenant, so no answer could be recorded: set the listener's tenant, or allTenants: true when it serves every one of them",
    });
}
