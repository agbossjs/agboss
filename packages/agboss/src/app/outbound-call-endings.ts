import { errorRecordOf } from "../core/error-record.js";
import { interruptFencedOf } from "./handed-over.js";
import { damagedCall, holdErrorOf } from "./hold-reason.js";
import { keepStepHold } from "../flow/context/step-hold.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import {
  isStoreOutcomeUnknown,
  isStoreWithoutVerdict,
} from "../infrastructure/store-call-timeout.js";
import { parsedStoredJson } from "../infrastructure/stored-step.js";
import { OutboundCallEventOutcome } from "../infrastructure/execution-audit-log.repository.js";
import {
  OutboundCallStatus,
  type OutboundCallRecord,
} from "../infrastructure/outbound-call.repository.js";
import { replayedFromOf } from "./outbound-call-business.js";
import {
  notExecutedError,
  supersededError,
  unreconciledError,
  resultNotStoredError,
} from "./outbound-call-errors.js";
import {
  maskedTextOf,
  notStoredOf,
  outcomeOf,
  subjectOf,
  told,
  type CallRun,
} from "./outbound-call-parts.js";
import { attemptOf, declinedBy, madeAsFound, makerOf } from "./outbound-call-maker.js";
import { bookReplayedCost, releaseCallCost } from "./outbound-call-cost.js";
import { relianceFor, reliedUpon } from "./outbound-call-reliance.js";
import {
  OutboundCallSendStatus,
  type OutboundCallOutcome,
  type OutboundCallUnreconciledReason,
} from "./outbound-call-types.js";
import type { OutboundCallError } from "../core/error-families/effect-errors.js";

/**
 * How a call ends (#505, #508), loaded with the protocol: replayed from a completed intent, or
 * badly — superseded by a newer attempt while it was in flight (an error, #795), or left pending with no verdict
 * `reconcile` could give.
 */

/**
 * Attempt `attempt` was answered after a newer one took the intent over (#508): both reached the
 * other system. Told as `AttemptSuperseded`, naming the newer attempt when the intent can still be read —
 * else "unknown", never a guess — and logged as an error on the instance's log, lease or none. The
 * newer attempt, `undefined` when unknown (#795: `OutboundCallError.Superseded.supersededBy`).
 */
export async function superseded<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  attempt: number,
): Promise<number | undefined> {
  // the read is for the report only: its failure is named, never thrown over the superseded error
  let unread = "";
  const found = await run.parts.repository.findByKey(run.key).catch((error: unknown) => {
    unread = ` (the intent could not be read: ${errorRecordOf(error).code})`;
    return undefined;
  });
  const newer = found === undefined || found.attempt === attempt ? undefined : found.attempt;
  const status = found?.status ?? OutboundCallStatus.Pending;
  told(run, OutboundCallEventOutcome.AttemptSuperseded, [status, attempt], { supersededBy: newer });
  const { name } = run.key;
  const { operation, target } = run.options;
  const by =
    newer === undefined ? "a newer attempt (which one is unknown)" : `attempt ${String(newer)}`;
  const text = `outbound call "${name}" (${operation} on ${target}) attempt ${String(attempt)} was answered after ${by} took its intent over${unread}: both reached ${target} — check it there`;
  run.parts.log.error("outbound-call.superseded", text, subjectOf(run));
  return newer;
}

/**
 * Attempt `attempt` was answered after a newer one took its intent over (#795): told and logged
 * (`superseded`), then the error the step fails with — never a normal outcome.
 */
export async function supersededErrorOf<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  attempt: number,
  cause?: unknown,
): Promise<OutboundCallError.Superseded> {
  const supersededBy = await superseded(run, attempt);
  const { idempotencyKey } = run;
  const { target, operation } = run.options;
  return supersededError({
    call: run.key.name,
    target,
    operation,
    idempotencyKey,
    attempt,
    supersededBy,
    cause,
  });
}

/**
 * Writes the end of attempt `attempt` (`write`, fenced): a refusal — its lease handed over while it
 * was in flight, its answer come too late — is logged as an error, then thrown: the answer is not
 * stored, the new holder reconciles the intent, the other system may have it twice.
 */
export async function fencedEnd<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  attempt: number,
  write: () => Promise<boolean>,
): Promise<boolean> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof ExecutionError.Fenced) {
      const { name } = run.key;
      const { operation, target } = run.options;
      const text = `outbound call "${name}" (${operation} on ${target}) attempt ${String(attempt)} was answered after its lease was handed over: the answer is not stored and the new holder reconciles the intent — check ${target} if it was sent again`;
      run.parts.log.error("outbound-call.answered-after-hand-over", text, subjectOf(run));
    }
    // the store gave no verdict on the write (#928, #1609): sent, but unrecorded — the next holder reconciles
    if (error instanceof Error && isStoreWithoutVerdict(error.cause)) {
      const { name } = run.key;
      const { operation, target } = run.options;
      const why = isStoreOutcomeUnknown(error.cause)
        ? `${error.cause.store}.${error.cause.operation}, outcome unknown`
        : error.cause.message;
      const text = `outbound call "${name}" (${operation} on ${target}) attempt ${String(attempt)} was sent, but its end was not recorded (${why}): the intent stays as it is and the next holder reconciles it — check ${target} if it was sent again`;
      run.parts.log.error("outbound-call.answer-unrecorded", text, subjectOf(run));
    }
    throw error;
  }
}

/**
 * `found` was pending under another execution's lease, expired and closed by this call's check
 * (#508): told `LeaseClosed`, naming that lease and the token it was held at, and logged as a
 * warning — its holder writes nothing under it again; what it still sends is fenced.
 */
export function leaseClosed<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  found: OutboundCallRecord,
): void {
  const { rootExecutionId, leaseExecutionId, token } = found;
  const closedLease = { rootExecutionId, leaseExecutionId, token };
  const moved = [found.status, found.attempt] as const;
  told(run, OutboundCallEventOutcome.LeaseClosed, moved, { closedLease });
  const { operation, target } = run.options;
  const text = `outbound call "${run.key.name}" (${operation} on ${target}) attempt ${String(found.attempt)} was pending under the lease of execution ${leaseExecutionId} at token ${String(token)}, expired: closed, the call is reconciled here — a send of it still hung may reach ${target} too, deduplicated only by call.idempotencyKey`;
  run.parts.log.warn("outbound-call.lease-closed", text, subjectOf(run));
}

/** Why `reconcile` could not settle a call: its code, what was said, what it threw. */
export interface Unreconciled {
  readonly reason: OutboundCallUnreconciledReason;
  readonly detail: string;
  readonly cause?: unknown;
}

/**
 * `reconcile` could not settle `found` (#505): told `Unknown`, and the error to throw — its detail
 * masked by the frame's mask (#508), its key named by its handle only.
 */
export async function unreconciledOf<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  found: OutboundCallRecord,
  why: Unreconciled,
): Promise<OutboundCallError.Unreconciled> {
  told(run, OutboundCallEventOutcome.Unknown, [OutboundCallStatus.Pending, found.attempt]);
  const { idempotencyKey } = run;
  const detail = await maskedTextOf(run, why.detail);
  const { target, operation } = run.options;
  const { reason, cause } = why;
  return unreconciledError({
    call: run.key.name,
    target,
    operation,
    idempotencyKey,
    reason,
    detail,
    cause,
  });
}

/** The result a completed intent keeps; one that is damaged is a hold: the call happened, nothing may take its place (#1763). */
function storedResult(name: string, found: OutboundCallRecord): unknown {
  const text = found.result ?? "null";
  try {
    return parsedStoredJson({ what: "outbound call result", text, ids: { name } });
  } catch (error) {
    throw error instanceof Error ? damagedCall(error) : error;
  }
}

/**
 * `found` was settled as not carried out by an operator (#1843): the step that made it fails with their word,
 * however often it runs again; another step or execution under the same business key may make the call.
 */
export function refuseSettled<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  found: OutboundCallRecord,
): void {
  if (found.settlement === undefined || replayedFromOf(run.key, found) !== undefined) return;
  releaseCallCost(run);
  // no effect, but this execution tried under the key: its undo marks it (#1621)
  if (makerOf(run, found) === run.frame.execution.executionId) declinedBy(run, found.attemptOwner);
  const { target, operation } = run.options;
  throw notExecutedError({
    call: run.key.name,
    target,
    operation,
    idempotencyKey: run.idempotencyKey,
  });
}

/**
 * A completed intent's stored result — masked by the PII policies — and who made it (#508); one
 * whose result was not stored is `OutboundCallError.ResultNotStored`, nothing sent again. Another execution's is given only
 * once the record names this one (#1621); `undefined`: it is not there any more, read again.
 */
export async function replayed<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  read: OutboundCallRecord,
): Promise<OutboundCallOutcome<TResult> | undefined> {
  // whose effect it is, whether or not its result can be given (#1621)
  madeAsFound(run, read);
  const reliance = relianceFor(run, attemptOf(run, read));
  const found = reliance === undefined ? read : await reliedUpon(run, read.attemptOwner, reliance);
  if (found === undefined) return undefined;
  const stored = storedResult(run.key.name, found);
  // answered, its result not stored (#508): no result to give, never the marker as one
  const notStored = notStoredOf(stored);
  if (notStored !== undefined)
    throw resultNotStoredError({
      call: run.key.name,
      target: run.options.target,
      operation: run.options.operation,
      reason: notStored,
    });
  const replayedFrom = replayedFromOf(run.key, found);
  const moved = [OutboundCallStatus.Completed, found.attempt] as const;
  told(run, OutboundCallEventOutcome.Replayed, moved, { replayedFrom });
  const outcome = outcomeOf(run, OutboundCallSendStatus.Replayed, stored, found.attempt);
  const endedAt = found.endedAt === undefined ? run.parts.clock.now() : new Date(found.endedAt);
  await bookReplayedCost(run, found.cost, outcome.result, endedAt);
  return replayedFrom === undefined ? outcome : { ...outcome, replayedFrom };
}

/**
 * A refusal by the tree's cancel (#909) is told (`Cancelled`: no intent or attempt was made) and
 * stops the tree as cancelled through the lease the step runs under; an intent no key opens (#1763) is kept as the
 * step's hold, whoever catches it; any other error as it is.
 */
export const cancelledBy =
  <TRequest, TResult>(run: CallRun<TRequest, TResult>) =>
  async (error: unknown): Promise<never> => {
    const held = holdErrorOf(error);
    if (held !== undefined) keepStepHold(held);
    const cancelled = interruptFencedOf(error);
    if (cancelled !== undefined) {
      told(run, OutboundCallEventOutcome.Cancelled, [OutboundCallStatus.Pending, 0]);
      run.frame.execution.lease?.cancelFound?.(cancelled);
    }
    throw error;
  };
