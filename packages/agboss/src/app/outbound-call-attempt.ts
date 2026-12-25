import { assertStepNotHeld } from "../flow/context/step-hold.js";
import { sentInSpan } from "./outbound-call-span.js";
import { stepIdentityOf } from "../infrastructure/step-rows.js";
import { definedOf } from "../infrastructure/clock.js";
import {
  failedOrPending,
  isDefiniteFailureOf,
  leftPending,
  type SentAttempt,
} from "./outbound-call-ambiguity.js";
import { mayBeCarriedOut } from "./outbound-call-unknown.js";
import { supersededErrorOf } from "./outbound-call-endings.js";
import { answerKept, failedAfterSettlement } from "./outbound-call-late.js";
import { bookCallCost } from "./outbound-call-cost.js";
import type { OutboundCallCost } from "../infrastructure/outbound-call-record.js";
import { outcomeOf, storedResultOf, type CallRun } from "./outbound-call-parts.js";
import { OutboundCallSendStatus, type OutboundCallOutcome } from "./outbound-call-types.js";

/**
 * One attempt of a call (#505, #1317): the lease renewed first, nothing sent once the step aborted,
 * the attempt bounded by the call's `timeout`, the answer stored fenced.
 */

/** The bound of one attempt (#1317): the call's `timeout` on the application's clock, aborting its signal. */
function attemptTimeoutOf<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  attemptEnd: AbortController,
): { readonly promise: Promise<never>; readonly stop: () => void } {
  const stopped = new AbortController();
  const promise: Promise<never> = run.parts.clock
    .sleep(run.options.timeout, stopped.signal)
    .then(() => {
      // `sleep` also resolves when it is stopped: the attempt ended first, so nothing timed out
      if (stopped.signal.aborted) return new Promise<never>(() => undefined);
      const error = new DOMException(
        `outbound call "${run.key.name}" attempt passed its timeout of ${String(run.options.timeout)} ms`,
        "TimeoutError",
      );
      // the attempt's signal ends only here, so `attemptEnd.signal.aborted` says the bound passed
      attemptEnd.abort(error);
      throw error;
    });
  // a timeout nobody raced any more must not be an unhandled rejection
  promise.catch(() => undefined);
  return {
    promise,
    stop: () => {
      stopped.abort();
    },
  };
}

/**
 * The answer of a send that passed its `timeout` (#1317): recorded like any answer — the intent
 * completed for its owner only while the lease and the attempt are still current (fenced) — so the
 * next call replays it and nothing is sent again. One that finds the lease handed over or a newer
 * attempt is told and logged as a late observation (`AttemptSuperseded`, the instance's log), never
 * a success: the new holder reconciles the intent by the call's key. An error or no answer leaves it
 * pending, in doubt. The owner is live until then, so no call of this instance resends meanwhile.
 */
async function lateAnswerOf<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  attempt: number,
  owner: string,
  sending: Promise<TResult>,
): Promise<void> {
  try {
    const answer = await sending.catch(async (error: unknown) => {
      // a failure for certain, after an operator said what became of the call: told, their word kept
      if (isDefiniteFailureOf(run, error)) await failedAfterSettlement(run, { attempt, owner });
      throw error;
    });
    const stored = await storedResultOf(run, answer);
    if (await answerKept(run, { attempt, owner }, stored)) return;
    // a newer attempt took the intent over meanwhile: both reached the other system
    await supersededErrorOf(run, attempt);
  } catch {
    // a late error, or a fence that refused the late write (already logged by `fencedEnd`): the
    // intent stays as it is — pending for the next holder's reconciliation
  } finally {
    run.parts.owners.delete(owner);
  }
}

/**
 * Sends attempt `attempt` of `owner`: the lease renewed first, nothing sent once the step aborted;
 * the answer stored fenced, only while `owner` still owns the attempt; an error recorded so too.
 */
export async function sendNow<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  sent: SentAttempt,
  cost?: OutboundCallCost,
): Promise<OutboundCallOutcome<TResult>> {
  const { attempt, owner } = sent;
  // sent again on the replay of its key: the earlier attempt may have been carried out, whatever becomes of this one
  if (sent.isEarlierUnknown) mayBeCarriedOut(run);
  // a call's key is made under the lease of the step (`callKeyIn` reads its fence), so a call that is sent has one
  const lease = definedOf(
    run.frame.execution.lease,
    "an outbound call is sent under the lease its key was made under",
  );
  await lease.renewNow();
  run.frame.execution.signal.throwIfAborted();
  const attemptEnd = new AbortController();
  const stepSignal = run.frame.execution.signal;
  const timedOut = attemptTimeoutOf(run, attemptEnd);
  const signal = AbortSignal.any([stepSignal, attemptEnd.signal]);
  // nothing leaves once another call of the step met a hold (#1763)
  assertStepNotHeld(stepIdentityOf(run.key));
  // nothing leaves after the holder's fence (#533): checked on its monotonic clock right before
  lease.assertHeld();
  mayBeCarriedOut(run);
  let answer: TResult;
  const sending = sentInSpan(run, attempt, signal);
  try {
    answer = await Promise.race([sending, timedOut.promise]);
  } catch (error) {
    if (attemptEnd.signal.aborted) {
      // the attempt's bound passed: the other system may have carried it out — never a definite
      // failure, whatever the call's classifier would say; the intent stays pending, in doubt, and
      // the send is still listened to: its late answer is recorded fenced, never lost (#1317)
      run.answer.isLate = true;
      run.answer.lateTail = lateAnswerOf(run, attempt, owner, sending);
      if (!stepSignal.aborted) {
        run.answer.isAnswered = true;
        leftPending(run, attempt, error);
      }
      throw error;
    }
    // aborted (a lost lease, a cancel): nobody knows what arrived — the intent stays pending
    const unsettled = signal.aborted ? undefined : await failedOrPending(run, sent, error);
    throw unsettled ?? error;
  } finally {
    timedOut.stop();
  }
  // stored masked (or a marker: the call happened); the step gets the answer as it is
  const stored = await storedResultOf(run, answer);
  // both reached the other system (#795): the step fails, never goes on as if all were well
  if (!(await answerKept(run, { attempt, owner }, stored))) {
    // the other system answered: a call joined to this one shares the error, never sends again
    run.answer.isAnswered = true;
    throw await supersededErrorOf(run, attempt);
  }
  bookCallCost(run, cost, answer, run.parts.clock.now());
  return outcomeOf(run, OutboundCallSendStatus.Sent, answer, attempt);
}
