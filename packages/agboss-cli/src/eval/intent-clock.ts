import { ChangeKind } from "@agboss/core/internal";
import { CliError } from "../cli/errors.js";
import type { Analysis } from "./approve-analysis.js";

/**
 * The clock check of a signature under an intent change (#1590): a record is signed after the intent change it cites, by the
 * ledger's order and by its signed time. The order holds when the intent is in the ledger first; the time holds when this
 * machine's clock is not behind the instant the intent was signed — else the batch would carry an earlier time than the intent
 * it cites and the gate would refuse it (`[eval.intent-after-record]`), so the command refuses before the key is touched.
 */

/** The signed time of the earliest valid signature of an intent change at its current content; none when the ledger holds none. */
export function intentSignedAt(found: Analysis, itemId: string, hash: string): string | undefined {
  const ledger = found.trust.ledger;
  if (ledger === undefined) return undefined;
  const at = (batchId: string): number =>
    ledger.batches.findIndex((one) => one.batchId === batchId);
  return [...ledger.records.values()]
    .filter(
      (one) =>
        one.entry.itemId === itemId &&
        one.entry.changeKind !== ChangeKind.Retire &&
        one.entry.surfaceHash === hash &&
        one.signer.status !== "revoked",
    )
    .sort((a, b) => at(a.batch.batchId) - at(b.batch.batchId))[0]?.batch.timestamp;
}

/** Refuses a signature under an intent change whose signed time this machine's clock has not reached. */
export function requireClockAfterIntent(
  found: Analysis,
  intent: { readonly itemId: string; readonly hash: string },
  command: string,
  now: Date,
): void {
  const signedAt = intentSignedAt(found, intent.itemId, intent.hash);
  if (signedAt === undefined) return;
  const ms = Date.parse(signedAt);
  if (Number.isFinite(ms) && now.getTime() >= ms) return;
  throw new CliError(
    "usage",
    "eval.intent-after-record",
    `agboss ${command}: cannot sign under ${intent.itemId} (signed at ${signedAt}) because this machine's clock is earlier (${now.toISOString()}) or the signed time does not read: sync the system clock so the record's time does not precede the intent change it cites`,
  );
}
