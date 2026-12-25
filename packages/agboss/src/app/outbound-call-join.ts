import { definedFields } from "../core/defined-fields.js";
import { stepIdentityOf } from "../infrastructure/step-rows.js";
import { OutboundCallEventOutcome } from "../infrastructure/execution-audit-log.repository.js";
import { OutboundCallStatus } from "../infrastructure/outbound-call.repository.js";
import { assertNotForUndo } from "./for-undo.js";
import { isHandedOver } from "./handed-over.js";
import { outcomeOf, told, type CallRun, type LiveCall } from "./outbound-call-parts.js";
import { declinedBy, madeBy, notMade } from "./outbound-call-maker.js";
import { relianceFor, reliedUpon } from "./outbound-call-reliance.js";
import { OutboundCallError } from "../core/error-families/effect-errors.js";
import { businessKeyConflict } from "../infrastructure/idempotency-errors.js";
import { seconds } from "../units/index.js";
import { OutboundCallSendStatus, type OutboundCallOutcome } from "./outbound-call-types.js";

/**
 * The calls this instance is making now (#505, #508): a second call of one key — two tool calls,
 * two branches, two executions under one business key — joins the first, never reconciles or
 * resends it; another fingerprint under that business key is a conflict, never joined. A step
 * aborted (a lost lease, a cancel, its timeout) owns its call no more.
 */

/**
 * The outcome of the call this instance is making now: shared when it succeeded, its error when
 * the other system answered with one (#508); anything else of the first call's own — its hand-over,
 * its cancel — is not this call's: it makes the call itself, under its own frame.
 */
async function joinedTo<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  joined: LiveCall,
  make: () => Promise<OutboundCallOutcome<TResult>>,
): Promise<OutboundCallOutcome<TResult>> {
  const { key } = run;
  // a step's key has no fingerprint, the call it joins neither: only a business key can differ
  if (joined.fingerprint !== key.fingerprint)
    throw businessKeyConflict({ effect: key.name, businessKeyHash: key.businessKeyHash });
  // the effect is whoever's the first call says, also when both get its error (#1621)
  const first = await sharedOf(run, joined)
    .finally(() => {
      notedAs(run, joined);
    })
    .catch(async (error: unknown) => {
      // it says that the effect happened, whose result nobody kept: relied on like a result
      if (error instanceof OutboundCallError.ResultNotStored && !(await isGiven(run, joined)))
        return undefined;
      throw error;
    });
  if (first === undefined || !(await isGiven(run, joined))) {
    notMade(run);
    return joinedOrMade(run, make);
  }
  told(run, OutboundCallEventOutcome.Joined, [OutboundCallStatus.Completed, first.attempt]);
  return outcomeOf(run, OutboundCallSendStatus.Joined, first.result, first.attempt);
}

/** Notes for the step of `run` what the first call says of its effect. */
function notedAs<TRequest, TResult>(run: CallRun<TRequest, TResult>, { answer }: LiveCall): void {
  const { made, declined } = answer;
  if (made !== undefined) madeBy(run, made);
  if (declined?.by === run.frame.execution.executionId) declinedBy(run, declined.attemptOwner);
}

/** Whether `run` may be given what the first call made: at once when it is its own, else once it relies on it (#1621). */
async function isGiven<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  { answer: { made } }: LiveCall,
): Promise<boolean> {
  const reliance = made === undefined ? undefined : relianceFor(run, made);
  if (made === undefined || reliance === undefined) return true;
  return (await reliedUpon(run, made.attemptOwner, reliance)) !== undefined;
}

/**
 * What the first call shares with `run`, which waits on it: its outcome, its error when the other
 * system answered with it (whatever was thrown), else `undefined`; `run`'s abort rejects the wait,
 * its listener removed once it ends.
 */
async function sharedOf<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  joined: LiveCall,
): Promise<OutboundCallOutcome<unknown> | undefined> {
  const { signal } = run.frame.execution;
  signal.throwIfAborted();
  let stop = (): void => undefined;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => {
      reject(signal.reason as Error);
    };
    // removed in `finally`, fired or not: no `once` needed
    signal.addEventListener("abort", stop);
  });
  const shared = joined.outcome.catch((error: unknown) => {
    // never a hand-over: that is the first call's own, this one makes the call under its lease (#928)
    if (joined.answer.isAnswered && !isHandedOver(error)) {
      const { unknown, isFailed, sentAs } = joined.answer;
      Object.assign(run.answer, definedFields({ unknown, isFailed, sentAs }));
      throw error;
    }
    return undefined;
  });
  try {
    return await Promise.race([shared, aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** The call of `run` joined when this instance is making it now; else made by `make`, live meanwhile. */
export async function joinedOrMade<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  make: () => Promise<OutboundCallOutcome<TResult>>,
): Promise<OutboundCallOutcome<TResult>> {
  const { parts, key } = run;
  // what it is known by while it is made: its step, whatever the lease (#1868), or its business key
  const live = stepIdentityOf(key);
  const joined = parts.live.get(live);
  if (joined !== undefined) return joinedTo(run, joined, make);
  const call = { fingerprint: key.fingerprint, outcome: make(), answer: run.answer };
  parts.live.set(live, call);
  const { signal } = run.frame.execution;
  const leave = (): void => {
    if (parts.live.get(live) === call) parts.live.delete(live);
  };
  // removed in `finally`, fired or not: no `once` needed
  signal.addEventListener("abort", leave);
  try {
    return await call.outcome;
  } finally {
    signal.removeEventListener("abort", leave);
    leave();
  }
}

/**
 * `work` as the owner of an attempt (#508): live in this instance from before its intent is recorded
 * or claimed until the attempt ends — a failure and a hand-over too — so no caller of this instance
 * ever takes it for gone; its lease is released only once it settled, so no other instance does.
 */
export async function owning<TRequest, TResult, TValue>(
  run: CallRun<TRequest, TResult>,
  owner: string,
  work: () => Promise<TValue>,
): Promise<TValue> {
  // a new attempt, before the store hears of it: a step run only for its undo has none (#1843)
  assertNotForUndo(run.key.name);
  const { owners } = run.parts;
  owners.add(owner);
  try {
    const attempt = work();
    // its lease stays open until it settled (#508): no other instance takes it for gone — a send
    // that passed its `timeout` is still out (#1317): its late answer is awaited too, up to the same
    // bound, past which the holder stops renewing without releasing and the lease expires by itself
    const tracked = attempt.then(
      () => run.answer.lateTail,
      () => run.answer.lateTail,
    );
    run.frame.execution.lease?.keepWhile?.(tracked, run.options.timeout);
    return await attempt;
  } finally {
    // a timed-out attempt keeps its owner live until its late answer settles (`lateAnswerOf`)
    if (run.answer.isLate !== true) owners.delete(owner);
  }
}

/** How often an undo looks whether the lease its call is pending under still lives. */
const HOLDER_LOOK = seconds(1);

/** One look's wait for the other holder of an undo's call; the undo's own bound ends the waiting. */
export async function pausedForHolder<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
): Promise<void> {
  const { signal } = run.frame.execution;
  await run.parts.clock.sleep(HOLDER_LOOK, signal);
  signal.throwIfAborted();
}
