import { assertNotForUndo } from "../../app/for-undo.js";
import { currentShadowRun } from "../../experiments/shadow-run.js";
import { assertOutsideRunOnce } from "../../app/idempotency-scope.js";
import { StepLocal } from "../../core/step-local.js";
import { systemClock, type Clock } from "../../infrastructure/clock.js";
import { waitOf } from "../../infrastructure/clock.js";
import type { Milliseconds } from "../../units/index.js";
import { ModelCallError, type CircuitBreaker } from "../circuit-breaker.js";
import { ModelFailure } from "../model-failure.js";
import { tellRetried } from "../transport/billed-answer.js";
import { delayBefore, isRetried, longestWaitOf, type RetryPolicy } from "../retry-policy.js";
import {
  attemptOnce,
  callerSignalOf,
  UnpreparedAttempt,
  type Attempt,
  type AttemptCarrier,
} from "./model-call.js";
import { abortErrorOf } from "./per-attempt.js";
import { shadowCallOf, shedOf } from "./shadow-shed.js";
import type { ProviderGate } from "./provider-gate.js";

/**
 * The one runner of a model call's attempts (#266, #385), shared by HTTP and transport providers:
 * each call is tried under the retry policy (only the listed failures, `Retry-After` honoured) as
 * one call — an attempt that was billed and is made again is told (`tellRetried`), so its spend is
 * recorded too; each attempt waits for room under the rate limit, the waits between them hold none;
 * a 429 slows the whole provider down; the breaker counts failed calls and, open, fails fast with `model.circuit-open` (its fallback is the
 * chat model's, `FallbackChatModel`).
 */

/** Everything a provider's calls run under besides the request; the application's clock, random for tests. */
export interface ResilienceOptions {
  readonly provider: string;
  readonly timeout: Milliseconds;
  /** A streamed answer's total wall-clock ceiling per attempt, whatever data keeps coming (#1462). */
  readonly maxStreamDuration: Milliseconds;
  /** What it retries and how long it waits; absent: a failed call is not tried again. */
  readonly retryPolicy?: RetryPolicy | undefined;
  /** The provider's breaker (its state in the application's `RateLimitRepository`); none = never open. */
  readonly breaker?: CircuitBreaker;
  /** The provider's `rateLimitPolicy` in this instance; none = no limit. */
  readonly gate?: ProviderGate;
  /** The timeout, the waits between attempts and `Retry-After` run on it (default: the system's). */
  readonly clock?: Clock;
  readonly random?: () => number;
}

/**
 * The attempts of a model call in flight (#1477): what `agboss eval shadow-replay` reads to let a
 * `@ModelProvider`'s own requests through its network block, and nothing else's.
 */
const modelCalls = new StepLocal<true>();

/** Whether the code running now is an attempt of a model call (a provider's request, its transport's `complete`). */
export const isInsideModelCall = (): boolean => modelCalls.getStore() === true;

/** The error of a call to a provider whose breaker is open. */
const circuitOpenError = (provider: string): ModelCallError =>
  new ModelCallError({
    code: "model.circuit-open",
    provider,
    message: `${provider} is failing; calls are paused`,
  });

/** An attempt that was made and is no refusal of the request itself: answered, or thrown. */
type Tried<T> = Exclude<Attempt<T>, { readonly kind: "rejected" }>;

/** How long to wait before the next attempt; `undefined` = stop (not retried, or Retry-After too long). */
function waitBefore<T>(
  attempt: Tried<T>,
  tries: number,
  options: ResilienceOptions,
): number | undefined {
  if (!isRetried(options.retryPolicy, attempt.failure, tries)) return undefined;
  const planned = delayBefore(options.retryPolicy, tries, options.random ?? Math.random);
  const retryAfter = attempt.retryAfter;
  if (retryAfter === undefined) return planned;
  return retryAfter > longestWaitOf(options.retryPolicy)
    ? undefined
    : Math.max(planned, retryAfter);
}

/** A 429 pauses the provider's whole queue for `Retry-After`, else the retry policy's next delay. */
async function slowDownOn429<T>(
  attempt: Tried<T>,
  tries: number,
  options: ResilienceOptions,
): Promise<void> {
  if (options.gate === undefined || attempt.failure !== ModelFailure.RateLimited) return;
  const pause =
    attempt.retryAfter ?? delayBefore(options.retryPolicy, tries, options.random ?? Math.random);
  await options.gate.slowDown(waitOf(pause));
}

/** What an attempt's end means: the answer to give, or a wait and a retry (a failure for good is thrown). */
type AttemptOutcome<T> = { readonly answer: T } | { readonly wait: number };

/** An attempt that failed for good: the error it threw, or the failed answer as it is. */
function endedWith<T>(attempt: Tried<T>): AttemptOutcome<T> {
  if (attempt.kind === "threw") throw attempt.error;
  return { answer: attempt.answer };
}

/**
 * What an answer that is no failure tells the breaker: a success — unless it is an error answer
 * (the provider's fault counts as a failure, a wrong request as nothing) or a stream that tells its
 * own end.
 */
async function tellBreakerOfAnswer<T>(
  attempt: Extract<Attempt<T>, { readonly kind: "answered" }>,
  options: ResilienceOptions,
): Promise<void> {
  if (attempt.refusal === "provider") await options.breaker?.recordFailure();
  else if (attempt.refusal === undefined && attempt.settledAtEnd !== true)
    await options.breaker?.recordSuccess();
}

/** A shadow run's 429 (#1665) sheds it: no retry, and the live queue is not slowed down — a live call meets the limit itself. */
async function shedAtLimit<T>(
  attempt: Attempt<T>,
  provider: string,
  carrier: AttemptCarrier<T>,
): Promise<void> {
  const shadow = currentShadowRun();
  if (shadow === undefined || attempt.kind === "rejected") return;
  if (attempt.failure !== ModelFailure.RateLimited) return;
  if (attempt.kind === "answered") await carrier.drop(attempt.answer);
  throw shedOf(shadow, provider, "rate_limit");
}

/** The end of attempt number `tries`: the breaker told, a 429 slowing the provider down. */
async function outcomeOf<T>(
  attempt: Attempt<T>,
  tries: number,
  options: ResilienceOptions,
  carrier: AttemptCarrier<T>,
): Promise<AttemptOutcome<T>> {
  await shedAtLimit(attempt, options.provider, carrier);
  // a request the provider refused itself: thrown as it is, never retried, the breaker not told
  if (attempt.kind === "rejected") throw attempt.error;
  if (attempt.kind === "answered" && attempt.failure === undefined) {
    await tellBreakerOfAnswer(attempt, options);
    return { answer: attempt.answer };
  }
  await slowDownOn429(attempt, tries, options);
  const wait = waitBefore(attempt, tries, options);
  if (wait === undefined) {
    await options.breaker?.recordFailure();
    return endedWith(attempt);
  }
  if (attempt.kind === "answered") await carrier.drop(attempt.answer);
  else tellRetried(attempt.error);
  return { wait };
}

/**
 * The wait before the next attempt. A caller that leaves (its own signal, or `app.cancel`) ends it at once, however
 * long a `Retry-After` it is: the call fails with what it was aborted with, and no attempt is made. Its last attempt
 * was the provider's failure, so the breaker is told of it — once, as for any call that failed; a store that cannot
 * take that does not hide the cancel.
 */
async function waitToRetry(
  clock: Clock,
  wait: number,
  caller: AbortSignal,
  breaker: CircuitBreaker | undefined,
): Promise<void> {
  await clock.sleep(waitOf(wait), caller);
  if (!caller.aborted) return;
  await breaker?.recordFailure().catch(() => undefined);
  throw abortErrorOf(caller);
}

/**
 * One call through its carrier: open breaker → `model.circuit-open`, else attempts until an end. Every
 * provider's call passes here, so one inside a `runOnce` is refused here too, before the breaker or the
 * provider hears of it (#1317).
 */
export async function runModelCall<T>(
  options: ResilienceOptions,
  carrier: AttemptCarrier<T>,
  caller: AbortSignal | null | undefined,
): Promise<T> {
  assertOutsideRunOnce(`a model call to ${options.provider}`);
  assertNotForUndo(`a model call to ${options.provider}`);
  const clock = options.clock ?? systemClock;
  const limits = {
    gate: options.gate,
    timeout: options.timeout,
    maxStreamDuration: options.maxStreamDuration,
    clock,
  };
  const shadow = shadowCallOf(options.provider);
  // open, or half-open with every probe taken: the call is refused
  const admission = await options.breaker?.admit();
  if (admission === "refused")
    throw shadow === undefined
      ? circuitOpenError(options.provider)
      : shedOf(shadow, options.provider, "circuit_open");
  // the breaker of a half-open probe: the one told when no attempt could be made
  const probed = admission === "probe" ? options.breaker : undefined;
  for (let tries = 1; ; tries++) {
    const attempt = await modelCalls
      .run(true, () => attemptOnce(carrier, limits, caller))
      .catch(async (error: unknown) => {
        if (!(error instanceof UnpreparedAttempt)) throw error;
        // No attempt reached the provider. Outside a probe that counts for nothing: the failure is the
        // credential service's, and the call fails over. A half-open probe is settled as a failure,
        // which opens the breaker again: a probe that could not be sent cannot show the provider is
        // back, and giving its slot back would admit more probes than `halfOpenProbes`. A caller that
        // left while it was readied tells the breaker nothing, as a cancel during the send does.
        if (!error.isCancelled) await probed?.recordFailure();
        throw error.cause;
      });
    const outcome = await outcomeOf(attempt, tries, options, carrier);
    if (!("wait" in outcome)) return outcome.answer;
    await waitToRetry(clock, outcome.wait, callerSignalOf(caller), options.breaker);
  }
}
