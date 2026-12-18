import { ChangeKind, LedgerCode, type VerifiedRecord } from "../../trust/ledger.js";
import type { CurrentIntent, IntentCheckContext } from "./intent-check-types.js";

/** The intent change a record cites, or why it is no ground for the record: the code of the finding and its words. */
export type CitedLookup =
  | { readonly ok: true; readonly current: CurrentIntent }
  | {
      readonly ok: false;
      readonly code: LedgerCode.IntentNotApproved | LedgerCode.IntentAfterRecord;
      readonly message: string;
    };

const notApproved = (message: string): CitedLookup => ({
  ok: false,
  code: LedgerCode.IntentNotApproved,
  message,
});

/**
 * Whether the intent's earliest signature came strictly before the record's batch in the ledger and not later by its signed
 * timestamp (#1590): the ledger is append-only, so the batch order cannot be rewritten after a push, and the signed timestamp
 * catches two new lines swapped on a branch. A timestamp that does not read fails closed.
 */
function signedBefore(
  context: IntentCheckContext,
  intent: VerifiedRecord,
  record: VerifiedRecord,
): boolean {
  const inLedger = context.at(intent) >= 0 && context.at(intent) < context.at(record);
  const intentMs = Date.parse(intent.batch.timestamp);
  const recordMs = Date.parse(record.batch.timestamp);
  return inLedger && Number.isFinite(intentMs) && Number.isFinite(recordMs) && intentMs <= recordMs;
}

const batchWords = (context: IntentCheckContext, one: VerifiedRecord): string =>
  `${one.batch.timestamp} (batch #${String(context.at(one) + 1)})`;

/**
 * The intent change file the record cites when it was approved (at its current content, by a signer not revoked), not retired
 * before the record was signed, and signed in an earlier batch than the record (#1590); why not otherwise.
 */
export function citedOf(
  context: IntentCheckContext,
  record: VerifiedRecord,
  itemId: string,
): CitedLookup {
  const current = context.input.intents.get(itemId);
  if (current === undefined)
    return notApproved(`cites ${itemId}, which no intent change file holds`);
  const own = context.all.filter((one) => one.entry.itemId === itemId);
  const approvals = own.filter(
    (one) =>
      one.entry.changeKind !== ChangeKind.Retire &&
      one.entry.surfaceHash === current.hash &&
      one.signer.status !== "revoked",
  );
  const [first] = approvals;
  if (first === undefined)
    return notApproved(
      `cites ${itemId}, which is a draft, or was edited after it was signed, or its signer was revoked: only a signed intent change counts`,
    );
  const retired = own.find(
    (one) => one.entry.changeKind === ChangeKind.Retire && one.signer.status !== "revoked",
  );
  if (retired !== undefined && context.at(retired) <= context.at(record))
    return notApproved(`cites ${itemId}, which was retired before this signature`);
  if (signedBefore(context, first, record)) return { ok: true, current };
  return {
    ok: false,
    code: LedgerCode.IntentAfterRecord,
    message: `signed at ${batchWords(context, record)} cites ${itemId}, which was signed at ${batchWords(context, first)}: the cited intent change must be signed in an earlier batch, not later by its signed time, than the record that rewrites or retires an expectation under it`,
  };
}
