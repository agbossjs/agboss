import { errorRecordOf } from "../core/error-record.js";
import { OutboundCallEventOutcome } from "../infrastructure/execution-audit-log.repository.js";
import {
  OutboundCallStatus,
  type OutboundCallRecord,
} from "../infrastructure/outbound-call.repository.js";
import type { Milliseconds } from "../units/index.js";
import type { OutboundCallError } from "../core/error-families/effect-errors.js";
import { unreconciledError } from "./outbound-call-errors.js";
import { fencedEnd, supersededErrorOf } from "./outbound-call-endings.js";
import { failedAfterSettlement } from "./outbound-call-late.js";
import { releaseCallCost } from "./outbound-call-cost.js";
import { NotSentTrust } from "./outbound-call-contract.js";
import {
  endExpiryOf,
  maskedFailureOf,
  subjectOf,
  told,
  type CallRun,
} from "./outbound-call-parts.js";
import { declinedBy } from "./outbound-call-maker.js";

/**
 * When the outcome of a call is not known (#657, #658), loaded with the protocol: an error `send`
 * threw is a definite failure only when the call's `isDefiniteFailure` says so — anything else
 * leaves the intent pending, for `reconcile`; and a `notSent()` is sent again only while the key is
 * younger than the other system's `keyRetention` by at least `attemptTimeout` — under
 * `NotSentTrust.KeyReplay` (#795); under `Lookup` at any age.
 */

/**
 * Whether `error` proves the other system did not carry the call out: only a `true` from the call's
 * `isDefiniteFailure`. No predicate, any other answer, or a predicate that throws: unknown.
 */
export function isDefiniteFailureOf<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  error: unknown,
): boolean {
  const { isDefiniteFailure } = run.options;
  if (isDefiniteFailure === undefined) return false;
  try {
    // only `true`: a JavaScript predicate's `"yes"` or `1` is no proof
    const answer: unknown = isDefiniteFailure(error);
    return answer === true;
  } catch (thrown) {
    const { code } = errorRecordOf(thrown);
    const why = `isDefiniteFailure of outbound call "${run.key.name}" (${run.options.operation} on ${run.options.target}) threw (${code}): the error is taken as of unknown outcome`;
    run.parts.log.warn("outbound-call.classifier-threw", why, subjectOf(run));
    return false;
  }
}

/**
 * The outcome of the call is unknown after attempt `attempt` threw `error`: its intent stays `Pending`
 * — nothing written, so the next call reconciles it — told `Ambiguous` and logged by the error's code,
 * never its text. `isDefinite`: this attempt was not carried out, an earlier one may have been.
 */
export function leftPending<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  attempt: number,
  error: unknown,
  isDefinite = false,
): void {
  told(run, OutboundCallEventOutcome.Ambiguous, [OutboundCallStatus.Pending, attempt]);
  const { code } = errorRecordOf(error);
  const { operation, target } = run.options;
  const why = isDefinite
    ? `was not carried out (${code}), but an earlier one is of unknown outcome`
    : `threw an error of unknown outcome (${code})`;
  const text = `outbound call "${run.key.name}" (${operation} on ${target}) attempt ${String(attempt)} ${why}: its intent stays pending, and the next call asks reconcile before anything is sent again`;
  run.parts.log.warn("outbound-call.outcome-unknown", text, subjectOf(run));
  if (!isDefinite)
    run.answer.unknown = unknownError(run, error, {
      reason: "attempt.unknown",
      detail: `attempt ${String(attempt)} ended with an error of unknown outcome (${code})`,
    });
}

/** A time the store wrote, in ms since the epoch; `undefined` when it wrote none (or not a time). */
const timeOf = (text: string | undefined): number | undefined => {
  // none is "undefined", which parses to NaN, like every text that is not a time
  const time = Date.parse(String(text));
  return Number.isFinite(time) ? time : undefined;
};

/** When `found`'s attempt left pending started, on the store's clock (#658). */
export function attemptStartedAtOf(found: OutboundCallRecord): Date | undefined {
  const time = timeOf(found.attemptStartedAt);
  return time === undefined ? undefined : new Date(time);
}

/**
 * The age of `found`'s key now (#658): from its first attempt's start to the read, both on the
 * store's clock, plus what passed since `readStarted` (taken before the read) on this instance's
 * monotonic clock — never less than the true age. `undefined` without both times.
 */
export function keyAgeOf<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  found: OutboundCallRecord,
  readStarted: number,
): Milliseconds | undefined {
  const first = timeOf(found.firstAttemptStartedAt);
  const read = timeOf(found.readAt);
  if (first === undefined || read === undefined) return undefined;
  const since = run.parts.clock.monotonicNow() - readStarted;
  return (Math.max(0, read - first) + Math.max(0, since)) as Milliseconds;
}

/**
 * Why a `notSent()` of `found` must not be sent again (#658), or `undefined` when it may: a
 * `Lookup`'s at any age; a `KeyReplay`'s only for a key whose age plus `attemptTimeout` (how long the
 * resend may take to arrive) is below its `keyRetention` — an age not recorded refuses (#795: the
 * trust was checked before anything was recorded or sent).
 */
export function keyRetentionRefusalOf<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  keyAge: Milliseconds | undefined,
): string | undefined {
  const { notSent, target } = run.options;
  if (notSent.trust === NotSentTrust.Lookup) return undefined;
  const { keyRetention } = notSent;
  const margin = run.options.timeout;
  // an age not recorded is as old as can be: refused
  if ((keyAge ?? Number.POSITIVE_INFINITY) + margin < keyRetention) return undefined;
  const kept = `${target} keeps keys for ${String(keyRetention)} ms (the recovery window), and a resend may take ${String(margin)} ms to arrive (the call's timeout)`;
  const age =
    keyAge === undefined
      ? "when the key was first sent is not recorded"
      : `the key was first sent ${String(Math.round(keyAge))} ms ago`;
  return `reconcile answered notExecuted(), but ${age}; ${kept}: a resend may be a new call, not a replay`;
}

/** One attempt of a call, as it was sent. */
export interface SentAttempt {
  readonly attempt: number;
  readonly owner: string;
  /**
   * An earlier attempt may have been carried out: this one was sent only because the other system
   * replays the key, so its refusal says nothing of the earlier one.
   */
  readonly isEarlierUnknown: boolean;
}

/** The call may have been carried out, for the reason `why` names. */
const unknownError = <TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  cause: unknown,
  why: Pick<OutboundCallError.Unreconciled, "reason" | "detail">,
): OutboundCallError.Unreconciled =>
  unreconciledError({
    call: run.key.name,
    target: run.options.target,
    operation: run.options.operation,
    idempotencyKey: run.idempotencyKey,
    ...why,
    cause,
  });

/**
 * An attempt threw `error`, its step not aborted: `Failed` (fenced, for its owner) only when
 * the call's `isDefiniteFailure` says the other system did not carry it out (#657); anything else
 * leaves it `Pending`, so the next call reconciles it before anything is sent again. A definite
 * failure answered after a newer attempt took the intent over is `OutboundCallError.Superseded`
 * (#795, the failure its `cause`): the newer attempt may have been carried out. One that follows an
 * attempt of unknown outcome leaves the intent `Pending` too: `OutboundCallError.Unreconciled`.
 */
export async function failedOrPending<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  { attempt, owner, isEarlierUnknown }: SentAttempt,
  error: unknown,
): Promise<OutboundCallError.Superseded | OutboundCallError.Unreconciled | undefined> {
  const isDefinite = isDefiniteFailureOf(run, error);
  if (!isDefinite || isEarlierUnknown) {
    // the other system's error, nothing to write: a call joined to this one shares it
    run.answer.isAnswered = true;
    leftPending(run, attempt, error, isDefinite);
    // the attempt was not carried out, an earlier one may have been: the call's outcome stays unknown
    return isDefinite
      ? unknownError(run, error, {
          reason: "earlier-attempt.unknown",
          detail: `attempt ${String(attempt)} was not carried out, which says nothing of the earlier one`,
        })
      : undefined;
  }
  const failure = await maskedFailureOf(run, error);
  const isFailed = () => run.parts.repository.markFailed(run.key, owner, failure, endExpiryOf(run));
  const isRecorded = await fencedEnd(run, attempt, isFailed);
  // shared only once the end is written (#928): a hand-over before it is nobody's answer to share
  run.answer.isAnswered = true;
  if (!isRecorded)
    return (await failedAfterSettlement(run, { attempt, owner }))
      ? undefined
      : supersededErrorOf(run, attempt, error);
  declinedBy(run, owner);
  releaseCallCost(run);
  told(run, OutboundCallEventOutcome.Failed, [OutboundCallStatus.Failed, attempt]);
  run.answer.isFailed = true;
  return undefined;
}
