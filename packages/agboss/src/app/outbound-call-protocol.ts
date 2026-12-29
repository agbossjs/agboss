import { mintedOwner } from "../infrastructure/attempt-owner.js";
import { ExecutionContextUnavailableError } from "../flow/context/errors.js";
import { currentFrame, rootFactsOf } from "../flow/context/frame.js";
import {
  OutboundCallEventOutcome,
  OutboundCallLeaseState,
} from "../infrastructure/execution-audit-log.repository.js";
import type { EffectKey, OutboundCallKey } from "../infrastructure/fenced-effect.repository.js";
import {
  OutboundCallStatus,
  type OutboundCallClaim,
  type OutboundCallRecord,
} from "../infrastructure/outbound-call.repository.js";
import { NotSentTrust } from "./outbound-call-contract.js";
import { checkedCall, keyedByRequest, stateOf } from "./outbound-call-business.js";
import { pinnedTo } from "./outbound-call-keys.js";
import { callKeyDigestOf } from "../infrastructure/business-key-digest.js";
import { noteReadCall } from "../flow/context/effect-makers.js";
import {
  inFlight,
  storedJson,
  told,
  type CallRun,
  type OutboundCallParts,
} from "./outbound-call-parts.js";
import { madeBy, makerOf } from "./outbound-call-maker.js";
import { assertNotUndoneCall } from "./outbound-call-reliance.js";
import { type OutboundCallOutcome, type OutboundCallRun } from "./outbound-call-types.js";
import { Ttl } from "../units/index.js";
import { cancelledBy, leaseClosed, refuseSettled, replayed } from "./outbound-call-endings.js";
import { reconciled, type RecordedRun } from "./outbound-call-reconcile.js";
import { joinedOrMade, owning, pausedForHolder } from "./outbound-call-join.js";
import { outcomeAfter, outcomeKnown } from "./outbound-call-unknown.js";
import { assertStepNotHeld } from "../flow/context/step-hold.js";
import { stepIdentityOf } from "../infrastructure/step-rows.js";
import { sendNow } from "./outbound-call-attempt.js";
import { callCostOf, nextCostOf, reserveCallCost } from "./outbound-call-cost.js";

export type { OutboundCallParts } from "./outbound-call-parts.js";

/**
 * The protocol of a call that leaves the system (#505), loaded on the first `Idempotency.sendOnce`:
 * the request masked for the store first (fails closed), then the intent of the key looked up
 * (fenced) and, by its state — completed: replayed; pending: reconciled; failed (for certain,
 * #657): sent again; none: recorded (fenced), then sent. An error `send` throws is a failure only
 * when the call's `isDefiniteFailure` says so, else the intent stays pending (#657); a `notSent()`
 * of a `KeyReplay` past its `keyRetention` is refused (#658, #795); an answer after a newer attempt
 * took the intent over is `OutboundCallError.Superseded` (#795). Before the network the lease is renewed (`renewNow`); the answer
 * is written back fenced — a refusal there is a hand-over, and the new holder reconciles. A new
 * attempt is a compare-and-set on the intent as read — its status, attempt and attempt owner (a
 * random id per claim): a call that loses it sends nothing and reads the intent again, a bounded
 * number of times. A call this instance is making now is joined, never reconciled or resent.
 */

/** How many times a call reads its intent when other calls keep moving it first. */
const MAX_READS = 3;

/**
 * `found` claimed for its next attempt, the price of that attempt reserved before (#1843) and kept reserved only when the
 * claim is this call's: what the record had reserved ended with a failure, or was another price.
 */
async function claimedAt<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  found: OutboundCallRecord,
  claim: OutboundCallClaim,
): Promise<boolean> {
  const undoReservation = reserveCallCost(run, claim.cost ?? undefined);
  let isClaimed = false;
  try {
    isClaimed = await run.parts.repository.markPending(run.key, stateOf(found), claim);
    return isClaimed;
  } finally {
    if (!isClaimed) undoReservation();
  }
}

/**
 * `found` moved to its next attempt — only while it is as read (a compare-and-set) — then sent;
 * `undefined` when another call moved it first: nothing sent.
 */
async function movedAndSent<TRequest, TResult>(
  { run, request }: RecordedRun<TRequest, TResult>,
  found: OutboundCallRecord,
  isNotSent: boolean,
): Promise<OutboundCallOutcome<TResult> | undefined> {
  // resent on the other system's replay of the key: whether the earlier attempt arrived stays unknown
  const isEarlierUnknown = isNotSent && run.options.notSent.trust === NotSentTrust.KeyReplay;
  const { executionId } = run.frame.execution;
  // ... and with it whose the effect is, when another execution made that one (#1621)
  const maker =
    isEarlierUnknown && makerOf(run, found) !== executionId ? undefined : run.key.origin;
  const { ttl, timeout } = run.options;
  const claim: OutboundCallClaim = {
    ...{ attempt: found.attempt + 1, attemptOwner: mintedOwner(maker) },
    // its own deadlines: the attempt before may have been made with others
    ...{ timeout, ttl: ttl === Ttl.Forever ? null : ttl },
    // and its own request (#1910), unless the one before may have arrived: a lookup asks about that one
    ...(isEarlierUnknown ? {} : { request }),
    ...nextCostOf(run, found, isEarlierUnknown),
  };
  const { attempt, attemptOwner } = claim;
  return owning(run, attemptOwner, async () => {
    if (!(await claimedAt(run, found, claim))) return undefined;
    if (isNotSent)
      told(run, OutboundCallEventOutcome.NotSent, [OutboundCallStatus.Pending, attempt]);
    madeBy(run, { by: maker === undefined ? undefined : executionId, attemptOwner, step: maker });
    return sendNow(
      run,
      { attempt, owner: attemptOwner, isEarlierUnknown },
      claim.cost ?? undefined,
    );
  });
}

/** The first attempt: the intent recorded (fenced), then sent. */
async function recordedAndSent<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  request: string,
): Promise<OutboundCallOutcome<TResult> | undefined> {
  const { frame, key, options } = run;
  const owner = mintedOwner(run.key.origin);
  const cost = callCostOf(run);
  // check room and hold reservation locally before saveIfAbsent so concurrent calls in one pass cannot both pass (#1843)
  const undoReservation = reserveCallCost(run, cost);
  const notSaved = { value: true };
  try {
    return await owning(run, owner, async () => {
      const isSaved = await run.parts.repository.saveIfAbsent(key, {
        rootExecutionId: rootFactsOf(frame.execution).executionId,
        executionId: frame.execution.executionId,
        workflow: frame.execution.workflow.name,
        target: options.target,
        operation: options.operation,
        idempotencyKey: run.idempotencyKey,
        request,
        attempt: 1,
        attemptOwner: owner,
        step: { nodeId: frame.step.nodeId, visitNumber: frame.step.visitNumber },
        ttl: options.ttl === Ttl.Forever ? null : options.ttl,
        timeout: options.timeout,
        ...(cost === undefined ? {} : { cost }),
      });
      notSaved.value = !isSaved;
      // another call recorded the same key at the same moment: an undo waits for that one (#1868)
      if (!isSaved && key.isCompensation === true) return undefined;
      if (!isSaved) throw inFlight(run);
      told(run, OutboundCallEventOutcome.Recorded, [OutboundCallStatus.Pending, 1]);
      madeBy(run, { by: frame.execution.executionId, attemptOwner: owner, step: key.origin });
      return sendNow(run, { attempt: 1, owner, isEarlierUnknown: false }, cost);
    });
  } finally {
    if (notSaved.value) undoReservation();
  }
}

/**
 * One read of the intent and what follows: recorded and sent, replayed, reconciled or sent again;
 * `undefined` when another call moved it first, or — of an undo — another holder is sending it. A read after such
 * a loss that finds it pending finds that call sending: in flight.
 */
async function settled<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  request: string,
  read: number,
): Promise<OutboundCallOutcome<TResult> | undefined> {
  // before the read (#658): what passes from here on ages the key the store read
  const readStarted = run.parts.clock.monotonicNow();
  const found = await run.parts.repository.findByKey(run.key);
  if (found === undefined) return recordedAndSent(run, request);
  // the wire key the intent was recorded with, whatever the secret is now (#1317d)
  const pinned = pinnedTo(run, found);
  assertNotUndoneCall(pinned, found);
  const state = await checkedCall(pinned, found);
  if (state === OutboundCallLeaseState.Live) return undefined;
  if (state === OutboundCallLeaseState.LeaseClosed) leaseClosed(pinned, found);
  if (found.status === OutboundCallStatus.Completed) return replayed(pinned, found);
  if (found.status === OutboundCallStatus.Failed) {
    refuseSettled(pinned, found);
    return movedAndSent({ run: pinned, request }, found, false);
  }
  if (read > 1) throw inFlight(pinned);
  const recorded = { run: pinned, request };
  return reconciled(recorded, found, readStarted, () => movedAndSent(recorded, found, true));
}

/**
 * The reads of one call: until one settles it, at most `MAX_READS`, then in flight. An undo is never in flight (#1868): it
 * looks again until its holder settled the call or is gone, and its own bound ends the looking, as an outcome unknown.
 */
async function sendOnce<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  request: string,
): Promise<OutboundCallOutcome<TResult>> {
  for (let read = 1; read <= MAX_READS; read += 1) {
    const outcome = await settled(run, request, read);
    if (outcome !== undefined) return outcome;
    if (run.key.isCompensation === true) {
      await pausedForHolder(run);
      read = 0; // counted anew: what the holder left is this undo's to settle
    }
  }
  throw inFlight(run);
}

/** `Idempotency.sendOnce`: the protocol, in the step's frame. */
export async function sendOutboundCall<TRequest, TResult>(
  parts: OutboundCallParts,
  stepKey: EffectKey | OutboundCallKey,
  options: OutboundCallRun<TRequest, TResult>,
): Promise<OutboundCallOutcome<TResult>> {
  const frame = currentFrame();
  if (frame === undefined)
    throw ExecutionContextUnavailableError.outside({ consumer: "Idempotency", field: "sendOnce" });
  // its fingerprint in the step's frame (#825): under the application's idempotency key
  const key = keyedByRequest(stepKey, options.request);
  const run: CallRun<TRequest, TResult> = {
    parts,
    key,
    options,
    frame,
    // minted now, kept by the intent: a found one is read back (`pinned`), never made again
    idempotencyKey: callKeyDigestOf(key),
    // Stryker disable next-line ObjectLiteral: `isAnswered` is only read as a truth value, where a missing one is `false`
    answer: { isAnswered: false },
  };
  // masked for the store, within the limit, before anything is read, recorded or sent
  const request = await storedJson(run, "request", options.request);
  // nothing else is made while nobody knows what became of another call of the step (#1843)
  assertStepNotHeld(stepIdentityOf(key));
  try {
    const outcome = await joinedOrMade(run, () => sendOnce(run, request));
    noteReadCall(frame.step, outcome.idempotencyKey);
    outcomeKnown(run);
    return outcome;
  } catch (error) {
    outcomeAfter(run, error);
    return cancelledBy(run)(error);
  }
}
