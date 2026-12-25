import { randomUUID } from "node:crypto";
import { OutboundCallLeaseState } from "../infrastructure/execution-audit-log.repository.js";
import { errorRecordOf } from "../core/error-record.js";
import { ExecutionContextUnavailableError } from "../flow/context/errors.js";
import { currentFrame, rootFactsOf } from "../flow/context/frame.js";
import { OutboundCallEventOutcome } from "../infrastructure/execution-audit-log.repository.js";
import type { EffectKey, OutboundCallKey } from "../infrastructure/fenced-effect.repository.js";
import {
  OutboundCallStatus,
  type OutboundCallRecord,
} from "../infrastructure/outbound-call.repository.js";
import { NotSentTrust } from "./outbound-call-contract.js";
import { checkedCall, keyedByRequest, stateOf } from "./outbound-call-business.js";
import { pinnedTo } from "./outbound-call-keys.js";
import { callKeyDigestOf } from "../infrastructure/business-key-digest.js";
import {
  lookupOf,
  outcomeOf,
  storedJson,
  storedResultOf,
  told,
  type CallRun,
  type OutboundCallParts,
} from "./outbound-call-parts.js";
import { inFlightError } from "./outbound-call-errors.js";
import {
  OutboundCallSendStatus,
  type OutboundCallOutcome,
  type OutboundCallRun,
  type OutboundCallUnreconciledReason,
} from "./outbound-call-types.js";
import { Ttl } from "../units/index.js";
import { isReconciliation, ReconciliationVerdict } from "./outbound-recovery.js";

import { attemptStartedAtOf, keyAgeOf, keyRetentionRefusalOf } from "./outbound-call-ambiguity.js";
import {
  cancelledBy,
  leaseClosed,
  refuseSettled,
  replayed,
  unreconciledOf,
} from "./outbound-call-endings.js";
import { failedAfterSettlement, lookupKept } from "./outbound-call-late.js";
import { joinedOrMade, owning } from "./outbound-call-join.js";
import { seconds } from "../units/index.js";
import { sendNow } from "./outbound-call-attempt.js";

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

/** A call, and its request as the store keeps it: masked, its JSON. */
interface RecordedRun<TRequest, TResult> {
  readonly run: CallRun<TRequest, TResult>;
  readonly request: string;
}

/** Another call holds the key: nothing sent. */
const inFlight = <TRequest, TResult>(run: CallRun<TRequest, TResult>) =>
  inFlightError({ ...run.options, call: run.key.name });

/**
 * `found` moved to its next attempt — only while it is as read (a compare-and-set) — then sent;
 * `undefined` when another call moved it first: nothing sent.
 */
async function movedAndSent<TRequest, TResult>(
  { run, request }: RecordedRun<TRequest, TResult>,
  found: OutboundCallRecord,
  isNotSent: boolean,
): Promise<OutboundCallOutcome<TResult> | undefined> {
  const { ttl, timeout } = run.options;
  // resent on the other system's replay of the key: whether the earlier attempt arrived stays unknown
  const isEarlierUnknown = isNotSent && run.options.notSent.trust === NotSentTrust.KeyReplay;
  const claim = {
    ...{ attempt: found.attempt + 1, attemptOwner: randomUUID() },
    // its own deadlines: the attempt before may have been made with others
    ...{ timeout, ttl: ttl === Ttl.Forever ? null : ttl },
    // and its own request (#1910), unless the one before may have arrived: a lookup asks about that one
    ...(isEarlierUnknown ? {} : { request }),
  };
  const { attempt, attemptOwner } = claim;
  return owning(run, attemptOwner, async () => {
    if (!(await run.parts.repository.markPending(run.key, stateOf(found), claim))) return undefined;
    if (isNotSent)
      told(run, OutboundCallEventOutcome.NotSent, [OutboundCallStatus.Pending, attempt]);
    return sendNow(run, { attempt, owner: attemptOwner, isEarlierUnknown });
  });
}

/**
 * The pending intent `found` (read from `readStarted` on, the monotonic clock), reconciled:
 * completed, sent again — a `KeyReplay`'s only inside its `keyRetention` (#658) —, or the step fails.
 */
async function reconciled<TRequest, TResult>(
  recorded: RecordedRun<TRequest, TResult>,
  found: OutboundCallRecord,
  readStarted: number,
): Promise<OutboundCallOutcome<TResult> | undefined> {
  const { run } = recorded;
  const unreconciled = (reason: OutboundCallUnreconciledReason, detail: string, cause?: unknown) =>
    unreconciledOf(run, found, { reason, detail, cause });
  const ages = {
    attemptStartedAt: attemptStartedAtOf(found),
    keyAge: keyAgeOf(run, found, readStarted),
  };
  const looked = { attempt: found.attempt, owner: found.attemptOwner };
  let verdict: unknown;
  try {
    verdict = await run.options.reconcile(lookupOf(run, found, ages));
  } catch (error) {
    const detail = `the lookup threw: ${errorRecordOf(error).message}`;
    throw await unreconciled("reconcile.threw", detail, error);
  }
  if (!isReconciliation(verdict))
    throw await unreconciled("reconcile.no-verdict", "the lookup gave no Reconciliation verdict");
  if (verdict.verdict === ReconciliationVerdict.NotExecuted) {
    // the key aged while reconcile ran too: measured again, now
    const refusal = keyRetentionRefusalOf(run, keyAgeOf(run, found, readStarted));
    if (refusal !== undefined) throw await unreconciled("key-retention.passed", refusal);
    const sent = await movedAndSent(recorded, found, true);
    // an operator may have settled it while the lookup ran: their word is kept, a contradiction told
    if (sent === undefined) await failedAfterSettlement(run, looked);
    return sent;
  }
  if (verdict.verdict === ReconciliationVerdict.Unknown)
    throw await unreconciled("reconcile.unknown", verdict.reason);
  const stored = await storedResultOf(run, verdict.result);
  // settled for its owner, which is gone; one that moved it on meanwhile wins: read again
  if (!(await lookupKept(run, looked, stored))) return undefined;
  return outcomeOf(run, OutboundCallSendStatus.Reconciled, verdict.result, found.attempt);
}

/** The first attempt: the intent recorded (fenced), then sent. */
async function recordedAndSent<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  request: string,
): Promise<OutboundCallOutcome<TResult> | undefined> {
  const { frame, key, options } = run;
  const owner = randomUUID();
  return owning(run, owner, async () => {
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
    });
    // another call recorded the same key at the same moment: an undo waits for that one (#1868)
    if (!isSaved && key.isCompensation === true) return undefined;
    if (!isSaved) throw inFlight(run);
    told(run, OutboundCallEventOutcome.Recorded, [OutboundCallStatus.Pending, 1]);
    return sendNow(run, { attempt: 1, owner, isEarlierUnknown: false });
  });
}

/** How often an undo looks whether the lease its call is pending under still lives. */
const HOLDER_LOOK = seconds(1);

/** One look's wait for the other holder of an undo's call; the undo's own bound ends the waiting. */
async function pausedForHolder<TRequest, TResult>(run: CallRun<TRequest, TResult>): Promise<void> {
  const { signal } = run.frame.execution;
  await run.parts.clock.sleep(HOLDER_LOOK, signal);
  signal.throwIfAborted();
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
  const state = await checkedCall(pinned, found);
  if (state === OutboundCallLeaseState.Live) return undefined;
  if (state === OutboundCallLeaseState.LeaseClosed) leaseClosed(pinned, found);
  if (found.status === OutboundCallStatus.Completed) return replayed(pinned, found);
  if (found.status === OutboundCallStatus.Failed) {
    refuseSettled(pinned, found);
    return movedAndSent({ run: pinned, request }, found, false);
  }
  if (read > 1) throw inFlight(pinned);
  return reconciled({ run: pinned, request }, found, readStarted);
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
  return joinedOrMade(run, () => sendOnce(run, request)).catch(cancelledBy(run));
}
