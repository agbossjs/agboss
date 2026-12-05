import { cutoffDigestOf, type RegisteredSigner, type VerifiedRegistry } from "./registry.js";
import {
  batchFingerprintOf,
  ledgerFinding,
  LedgerCode,
  type LedgerBatch,
  type LedgerFinding,
} from "./ledger.js";

/**
 * The cutoffs of the registry (#1467): what a retired or a revoked key signed after the registry left it
 * does not count, and what it signed before stays in the chains. A revoked key's cutoff is what keeps a
 * batch it signs later, naming an honest approver's head as the one it replaces, from pushing that head out.
 */

/** The file-order batches of `key` that stand past the cutoff the registry pinned: all of them when there is none. */
function pastCutoff(
  signed: readonly LedgerBatch[],
  cutoffDigest: string | undefined,
): readonly LedgerBatch[] {
  // the batches past the longest file-order prefix that matches the digest are refused: all of the key's when none does
  let matched = -1;
  for (let at = 0; at <= signed.length; at += 1)
    if (cutoffDigestOf(signed.slice(0, at).map(batchFingerprintOf)) === cutoffDigest) matched = at;
  return signed.slice(Math.max(matched, 0));
}

/** Why a batch of a key that left the registry is refused. */
function refusalOf(
  signer: RegisteredSigner,
  batch: LedgerBatch,
  hasCutoff: boolean,
): LedgerFinding {
  const what = signer.status === "revoked" ? "revoked" : "retired";
  const code = signer.status === "revoked" ? LedgerCode.Revoked : LedgerCode.Retired;
  return ledgerFinding(
    code,
    hasCutoff
      ? `batch ${batch.batchId}: signed by ${signer.id}'s key, ${what} by the registry before it`
      : `batch ${batch.batchId}: ${signer.id}'s key was ${what} with no ledgerCutoffDigest`,
    { batchId: batch.batchId },
  );
}

/** The batches a retired or revoked key signed after it left: they are refused. */
export function checkCutoffs(
  batches: readonly LedgerBatch[],
  registry: VerifiedRegistry,
  findings: LedgerFinding[],
): ReadonlySet<string> {
  const refused = new Set<string>();
  for (const signer of registry.signers.values()) {
    if (signer.status === "active") continue;
    // in file order: a line added later stands later, whatever its timestamp says
    const signed = batches.filter((batch) => batch.signer === signer.key.fingerprint);
    // no cutoff recorded: nothing says which batches were first, so none of the key's counts
    for (const batch of pastCutoff(signed, signer.ledgerCutoffDigest)) {
      refused.add(batch.batchId);
      findings.push(refusalOf(signer, batch, signer.ledgerCutoffDigest !== undefined));
    }
  }
  return refused;
}

/**
 * The fingerprints of the batches the hardware ratchet leaves at the policy's level: those among the ones that verify at that level
 * which come first in file order and which the ratchet's `ledgerCutoffDigest` names. None for a hardware first key
 * (every batch needs the touch) or when no prefix matches the digest. The ratchet only raises the level: a batch
 * it does not name needs hardware, one it does is held to what the policy asked, never less.
 */
export function beforeRatchetOf(
  verifiedAtPolicy: readonly LedgerBatch[],
  registry: VerifiedRegistry,
): ReadonlySet<string> {
  // by fingerprint, never by id: a batch that reuses an early batch's id is another batch
  const { hardwareSince, hardwareCutoffDigest } = registry;
  // no digest names no prefix: the loop below matches none, and the set is empty
  if (hardwareSince === undefined) return new Set();
  let matched = 0;
  for (let at = 0; at <= verifiedAtPolicy.length; at += 1)
    if (
      cutoffDigestOf(verifiedAtPolicy.slice(0, at).map(batchFingerprintOf)) === hardwareCutoffDigest
    )
      matched = at;
  return new Set(verifiedAtPolicy.slice(0, matched).map(batchFingerprintOf));
}

/** The ids held by more than one line: such an id is refused whole, whoever signed the lines. */
export function duplicatedIdsOf(
  batches: readonly LedgerBatch[],
  findings: LedgerFinding[],
): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const batch of batches) counts.set(batch.batchId, (counts.get(batch.batchId) ?? 0) + 1);
  const duplicated = new Set<string>();
  for (const [batchId, count] of counts) {
    if (count < 2) continue;
    duplicated.add(batchId);
    findings.push(
      ledgerFinding(
        LedgerCode.Malformed,
        `batch ${batchId}: ${String(count)} lines of the ledger hold this id`,
        { batchId },
      ),
    );
  }
  return duplicated;
}
