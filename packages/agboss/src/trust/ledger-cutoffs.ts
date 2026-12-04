import { cutoffDigestOf, type VerifiedRegistry } from "./registry.js";
import { ledgerFinding, LedgerCode, type LedgerBatch, type LedgerFinding } from "./ledger.js";

/** The cutoff of a retired signer's key (#1467): what it signed after its retirement does not count. */

/** The batches a retired key signed after its retirement: they are refused. */
export function checkCutoffs(
  batches: readonly LedgerBatch[],
  registry: VerifiedRegistry,
  findings: LedgerFinding[],
): ReadonlySet<string> {
  const refused = new Set<string>();
  for (const signer of registry.signers.values()) {
    if (signer.status !== "retired") continue;
    // no cutoff recorded: nothing says which batches were first, so none of the key's counts
    if (signer.ledgerCutoffDigest === undefined) {
      for (const batch of batches.filter((one) => one.signer === signer.key.fingerprint)) {
        refused.add(batch.batchId);
        findings.push(
          ledgerFinding(
            LedgerCode.Retired,
            `batch ${batch.batchId}: ${signer.id}'s key was retired with no ledgerCutoffDigest`,
            { batchId: batch.batchId },
          ),
        );
      }
      continue;
    }
    // in file order: a line added later stands later, whatever its timestamp says
    const signed = batches.filter((batch) => batch.signer === signer.key.fingerprint);
    // the batches past the longest file-order prefix that matches the digest are refused: all of the key's when none does
    let matched = -1;
    for (let at = 0; at <= signed.length; at += 1)
      if (
        cutoffDigestOf(signed.slice(0, at).map((one) => one.batchId)) === signer.ledgerCutoffDigest
      )
        matched = at;
    for (const batch of signed.slice(Math.max(matched, 0))) {
      refused.add(batch.batchId);
      findings.push(
        ledgerFinding(
          LedgerCode.Retired,
          `batch ${batch.batchId}: signed by ${signer.id}'s key, retired by the registry before it`,
          { batchId: batch.batchId },
        ),
      );
    }
  }
  return refused;
}
