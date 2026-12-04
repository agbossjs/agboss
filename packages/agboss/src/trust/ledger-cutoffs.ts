import { cutoffDigestOf, type RegisteredSigner, type VerifiedRegistry } from "./registry.js";
import {
  ledgerFinding,
  LedgerCode,
  type LedgerBatch,
  type LedgerFinding,
  type SigningMode,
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
    if (cutoffDigestOf(signed.slice(0, at).map((one) => one.batchId)) === cutoffDigest)
      matched = at;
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
 * The place in file order from which the batches need a hardware key: 0 for a registry whose first key is
 * hardware, the length of the longest prefix the ratchet's `ledgerCutoffDigest` names otherwise (none matches:
 * every batch). `undefined` while the registry holds software keys only.
 */
export function hardwareStartOf(
  batches: readonly LedgerBatch[],
  registry: VerifiedRegistry,
): number | undefined {
  const { hardwareSince, hardwareCutoffDigest } = registry;
  if (hardwareSince === undefined) return undefined;
  if (hardwareCutoffDigest === undefined) return 0;
  let matched = 0;
  for (let at = 0; at <= batches.length; at += 1)
    if (cutoffDigestOf(batches.slice(0, at).map((one) => one.batchId)) === hardwareCutoffDigest)
      matched = at;
  return matched;
}

/** The level batch `at` is verified at: the registry's ratchet lifts the policy's level, never lowers it. */
export function levelOf(
  at: number,
  hardwareFrom: number | undefined,
  mode: SigningMode,
): SigningMode {
  if (hardwareFrom === undefined) return mode;
  return at >= hardwareFrom ? "hardware" : mode === "hardware" ? "ssh-key" : mode;
}
