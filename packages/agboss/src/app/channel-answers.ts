import { ConfigError } from "../core/error-families/config-errors.js";
import { ValidationError } from "../core/error-families/effect-errors.js";
import { LimitError } from "../core/error-families/limit-errors.js";
import { PauseError } from "../core/error-families/pause-errors.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import type { PauseClosedReason } from "../infrastructure/pause-record.js";
import { isOtherBuilds, isPersonRefused, isReplyRefused } from "./answer-verdict.js";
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
   * This instance cannot tell who may answer, or may not continue the execution: another build's, in a rolling deployment. It says
   * nothing about the person or the answer: "not possible right now, please try again". The pause waits on.
   */
  NotPossibleNow = "not-possible-now",
}

/** A refusal to tell the person about: acknowledged, never delivered again, unless it `mayPass`. */
export interface ChannelRefusal {
  readonly reason: ChannelRefusalReason;
  /** How the pause closed; with `Closed` only. */
  readonly closedAs?: PauseClosedReason;
  /**
   * The same answer may be taken when it is delivered again (another instance has the pause's channel): tell the person, and answer
   * the vendor with a `5xx`, never a `2xx`. With `NotPossibleNow` only; absent, no redelivery changes the refusal.
   */
  readonly mayPass?: true;
  /** What a reply must look like, in words for the person; with `NotUnderstood`, when it is known. */
  readonly expected?: string;
}

const refusedAs = (reason: ChannelRefusalReason): ChannelRefusal => ({ reason });

function pauseRefusalOf(error: unknown): ChannelRefusal | undefined {
  if (error instanceof PauseError.Closed)
    return { reason: ChannelRefusalReason.Closed, closedAs: error.reason };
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
 * Why `app.enqueueResume` refused an answer, to tell the person; acknowledge it with a 2xx, but one that `mayPass` with a 5xx:
 * this instance cannot take the answer now (another build's channel, a build that may not continue the execution), another may.
 * `undefined` for every other failure (a store that is down, an instance that stops, a pause changed meanwhile, an
 * interpreter whose service is down): the same delivery may succeed later, so the transport answers a 5xx and records nothing
 * about the delivery.
 *
 * **For channel transport packages only.** A pause's message or id is never part of it.
 */
export function channelRefusalOf(error: unknown): ChannelRefusal | undefined {
  if (error instanceof ValidationError.DtoInvalid)
    return refusedAs(ChannelRefusalReason.InvalidValue);
  if (error instanceof ExecutionError.Held || error instanceof ExecutionError.ExternallyPaused)
    return refusedAs(ChannelRefusalReason.OnHold);
  if (isOtherBuilds(error)) return { reason: ChannelRefusalReason.NotPossibleNow, mayPass: true };
  if (error instanceof LimitError) return refusedAs(ChannelRefusalReason.LimitReached);
  return pauseRefusalOf(error);
}

/**
 * Throws `ConfigError.Option` when an answer recorded with `app.enqueueResume` on this instance would never be continued: an
 * instance that only reads its stores, or one whose role runs nothing over pauses in the memory of its own process. A
 * listener calls it before it takes its first request, and never falls back to `app.resume`.
 *
 * **For channel transport packages only.** It reads how the instance is built, not which workers are alive now.
 */
export function assertTakesChannelAnswers(app: object): void {
  const { unansweredWhy } = channelSeamOf(app);
  if (unansweredWhy === undefined) return;
  throw new ConfigError.Option({
    message: `[channel.answers-not-continued] the channel cannot take answers on this instance: ${unansweredWhy}`,
  });
}
