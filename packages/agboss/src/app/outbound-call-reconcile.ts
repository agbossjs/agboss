import { errorRecordOf } from "../core/error-record.js";
import type { OutboundCallRecord } from "../infrastructure/outbound-call.repository.js";
import { keyAgeOf, keyRetentionRefusalOf, attemptStartedAtOf } from "./outbound-call-ambiguity.js";
import { NotSentTrust } from "./outbound-call-contract.js";
import { failedAfterSettlement, lookupKept } from "./outbound-call-late.js";
import { bookCallCost } from "./outbound-call-cost.js";
import { attemptOf, madeAsFound } from "./outbound-call-maker.js";
import { lookupOf, outcomeOf, storedResultOf, type CallRun } from "./outbound-call-parts.js";
import { relianceFor, reliedUpon } from "./outbound-call-reliance.js";
import {
  OutboundCallSendStatus,
  type OutboundCallOutcome,
  type OutboundCallUnreconciledReason,
} from "./outbound-call-types.js";
import { mayBeCarriedOut, outcomeKnown, unsettledBy } from "./outbound-call-unknown.js";
import { isReconciliation, ReconciliationVerdict } from "./outbound-recovery.js";

/** A call and its request as the store keeps it: masked JSON. */
export interface RecordedRun<TRequest, TResult> {
  readonly run: CallRun<TRequest, TResult>;
  readonly request: string;
}

/** Handles a `NotExecuted` reconciliation verdict: checks retention, clears unknown state for lookups, and resends. */
async function reconcileNotExecuted<TRequest, TResult>(
  recorded: RecordedRun<TRequest, TResult>,
  found: OutboundCallRecord,
  readStarted: number,
  looked: { readonly attempt: number; readonly owner: string },
  resend: () => Promise<OutboundCallOutcome<TResult> | undefined>,
): Promise<OutboundCallOutcome<TResult> | undefined> {
  const { run } = recorded;
  const refusal = keyRetentionRefusalOf(run, keyAgeOf(run, found, readStarted));
  if (refusal !== undefined)
    return unsettledBy(run, found, { reason: "key-retention.passed", detail: refusal });
  // a lookup of the other system's own record is trusted until the call leaves again; KeyReplay says nothing of the earlier attempt
  if (run.options.notSent.trust === NotSentTrust.Lookup) outcomeKnown(run);
  const sent = await resend();
  // an operator may have settled it while the lookup ran: their word is kept, a contradiction told
  if (sent === undefined) await failedAfterSettlement(run, looked);
  return sent;
}

/**
 * The pending intent `found` (read from `readStarted` on, the monotonic clock), reconciled:
 * completed, sent again via `resend` — a `KeyReplay`'s only inside its `keyRetention` (#658) —, or the step fails.
 */
export async function reconciled<TRequest, TResult>(
  recorded: RecordedRun<TRequest, TResult>,
  found: OutboundCallRecord,
  readStarted: number,
  resend: () => Promise<OutboundCallOutcome<TResult> | undefined>,
): Promise<OutboundCallOutcome<TResult> | undefined> {
  const { run } = recorded;
  const unsettled = (reason: OutboundCallUnreconciledReason, detail: string, cause?: unknown) =>
    unsettledBy(run, found, { reason, detail, cause });
  const ages = {
    attemptStartedAt: attemptStartedAtOf(found),
    keyAge: keyAgeOf(run, found, readStarted),
  };
  // it may have been carried out, whatever becomes of the lookup (#1621, #1843)
  madeAsFound(run, found);
  mayBeCarriedOut(run);
  const looked = { attempt: found.attempt, owner: found.attemptOwner };
  let verdict: unknown;
  try {
    verdict = await run.options.reconcile(lookupOf(run, found, ages));
  } catch (error) {
    const detail = `the lookup threw: ${errorRecordOf(error).message}`;
    return unsettled("reconcile.threw", detail, error);
  }
  if (!isReconciliation(verdict))
    return unsettled("reconcile.no-verdict", "the lookup gave no Reconciliation verdict");
  if (verdict.verdict === ReconciliationVerdict.NotExecuted)
    return reconcileNotExecuted(recorded, found, readStarted, looked, resend);
  if (verdict.verdict === ReconciliationVerdict.Unknown)
    return unsettled("reconcile.unknown", verdict.reason);
  const stored = await storedResultOf(run, verdict.result);
  // settled for its owner, which is gone; one that moved it on meanwhile wins: read again
  if (!(await lookupKept(run, looked, stored))) return undefined;
  // another's effect, settled here: relied on before it is given (#1621)
  const reliance = relianceFor(run, attemptOf(run, found));
  if (reliance !== undefined && (await reliedUpon(run, found.attemptOwner, reliance)) === undefined)
    return undefined;
  bookCallCost(run, found.cost, verdict.result, run.parts.clock.now());
  return outcomeOf(run, OutboundCallSendStatus.Reconciled, verdict.result, found.attempt);
}
