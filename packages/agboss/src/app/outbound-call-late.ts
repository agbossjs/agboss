import { ExecutionError } from "../core/error-families/run-errors.js";
import { OutboundCallEventOutcome } from "../infrastructure/execution-audit-log.repository.js";
import {
  OutboundCallStatus,
  type OutboundCallRecord,
} from "../infrastructure/outbound-call.repository.js";
import { stateOf } from "./outbound-call-business.js";
import { fencedEnd, superseded } from "./outbound-call-endings.js";
import { isHeldFor } from "./outbound-call-unknown.js";
import { endExpiryOf, subjectOf, told, type CallRun } from "./outbound-call-parts.js";

/**
 * The end of an attempt an operator may have settled first (#1843, `app.settleOutboundCall`): what the other
 * system says is the truth. An answer that says the call was carried out takes the operator's word's place,
 * their settlement kept beside it; either way it is told and logged, so it is never lost in silence.
 */

/** One attempt that ended: its number and its owner. */
export interface EndedAttempt {
  readonly attempt: number;
  readonly owner: string;
}

/** The call of `run`, when an operator settled this very attempt. */
async function settledBy<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  { attempt, owner }: EndedAttempt,
): Promise<OutboundCallRecord | undefined> {
  const { repository } = run.parts;
  const { tenantId } = run.key;
  const isIts = (row: OutboundCallRecord): boolean =>
    row.attempt === attempt && row.attemptOwner === owner;
  const sent = await repository.findByTenantIdAndIdempotencyKey(tenantId, run.idempotencyKey);
  if (sent === undefined) return undefined;
  // a file of a version up to 0.1.3 may hold a row under each of two leases, sent with one key: this attempt's is meant
  const found = isIts(sent)
    ? sent
    : (await repository.findAllByTenantIdAndRootExecutionId(tenantId, sent.rootExecutionId)).find(
        isIts,
      );
  return found?.settlement === undefined ? undefined : found;
}

/** Tells and logs what the other system said after an operator had settled the call. */
function toldLate<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  found: OutboundCallRecord,
  isExecuted: boolean,
): void {
  const { attempt, settlement } = found;
  const status = isExecuted ? OutboundCallStatus.Completed : found.status;
  told(run, OutboundCallEventOutcome.AnsweredAfterSettlement, [status, attempt]);
  const { operation, target } = run.options;
  const said = isExecuted ? "it was carried out" : "it was not carried out";
  const kept = isExecuted ? "the answer is kept" : "the operator's word is kept";
  // Stryker disable next-line OptionalChaining: callers replacesSettlement and failedAfterSettlement guarantee found.settlement is defined
  const text = `outbound call "${run.key.name}" (${operation} on ${target}, key ${run.idempotencyKey}) attempt ${String(attempt)} was answered after an operator had settled it as ${String(settlement?.outcome)}: ${target} says that ${said}; ${kept} — check what was done on the operator's word`;
  // Stryker disable next-line OptionalChaining: callers replacesSettlement and failedAfterSettlement guarantee found.settlement is defined
  const isContradicted = isExecuted !== (settlement?.outcome === "executed");
  run.parts.log[isContradicted ? "error" : "warn"](
    "outbound-call.answered-after-settlement",
    text,
    subjectOf(run),
  );
}

/** Whether the answer `stored` took the place of an operator's word on this attempt. */
async function replacesSettlement<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  ended: EndedAttempt,
  stored: string,
): Promise<boolean> {
  const found = await settledBy(run, ended);
  if (found?.settlement === undefined) return false;
  const isKept = await run.parts.repository.settle({
    tenantId: run.key.tenantId,
    idempotencyKey: run.idempotencyKey,
    expected: { ...stateOf(found), settledAs: found.settlement.outcome },
    ending: { status: OutboundCallStatus.Completed, result: stored },
    expiresAt: endExpiryOf(run),
  });
  // moved on since the read: a newer attempt has the call, as for any answer that comes too late
  if (isKept) toldLate(run, found, true);
  return isKept;
}

/**
 * An answer to the very call its step is held for (#1843): the hold fenced the lease the call was sent under, but the
 * answer is what the held execution waits for. Kept while the attempt is still the pending one, by compare-and-set.
 */
async function answersHold<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  { attempt, owner }: EndedAttempt,
  stored: string,
): Promise<boolean> {
  if (!isHeldFor(run)) return false;
  const isKept = await run.parts.repository.settle({
    tenantId: run.key.tenantId,
    idempotencyKey: run.idempotencyKey,
    expected: { status: OutboundCallStatus.Pending, attempt, attemptOwner: owner },
    ending: { status: OutboundCallStatus.Completed, result: stored },
    expiresAt: endExpiryOf(run),
  });
  if (isKept) told(run, OutboundCallEventOutcome.Sent, [OutboundCallStatus.Completed, attempt]);
  return isKept;
}

/**
 * Records that attempt `ended` was answered with `stored`: `true` once it is kept, as the attempt's own end or
 * in place of an operator's word; `false` when a newer attempt has the call. A lease handed over meanwhile is
 * thrown as ever, an operator's word on this attempt corrected first.
 */
export async function answerKept<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  ended: EndedAttempt,
  stored: string,
): Promise<boolean> {
  const { attempt, owner } = ended;
  if (await answersHold(run, ended, stored)) return true;
  const isCompleted = () =>
    run.parts.repository.markCompleted(run.key, owner, stored, endExpiryOf(run));
  try {
    if (await fencedEnd(run, attempt, isCompleted)) {
      told(run, OutboundCallEventOutcome.Sent, [OutboundCallStatus.Completed, attempt]);
      return true;
    }
  } catch (error) {
    // the hand-over is what stops the step, whatever the store says of the settlement
    if (error instanceof ExecutionError.Fenced)
      await replacesSettlement(run, ended, stored).catch(() => undefined);
    throw error;
  }
  return replacesSettlement(run, ended, stored);
}

/**
 * Records what a lookup learned of the pending attempt `ended`, that it was carried out with `stored`: `true` once it
 * is kept, as the attempt's end or in place of the word an operator gave while the lookup ran. `false` when another
 * lookup ended it first, or a newer attempt has the call: that one is told and logged, for both may have been carried out.
 */
export async function lookupKept<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  ended: EndedAttempt,
  stored: string,
): Promise<boolean> {
  const { attempt, owner } = ended;
  const { repository } = run.parts;
  try {
    if (await repository.markCompleted(run.key, owner, stored, endExpiryOf(run))) {
      told(run, OutboundCallEventOutcome.Reconciled, [OutboundCallStatus.Completed, attempt]);
      return true;
    }
  } catch (error) {
    if (error instanceof ExecutionError.Fenced)
      await replacesSettlement(run, ended, stored).catch(() => undefined);
    throw error;
  }
  if (await replacesSettlement(run, ended, stored)) return true;
  const now = await repository.findByKey(run.key);
  if (now !== undefined && now.attempt > attempt) await superseded(run, attempt);
  return false;
}

/** Whether an operator had settled the attempt that now failed for certain: told and logged, their word kept. */
export async function failedAfterSettlement<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  ended: EndedAttempt,
): Promise<boolean> {
  const found = await settledBy(run, ended);
  if (found === undefined) return false;
  toldLate(run, found, false);
  return true;
}
