import {
  cutoffDigestOf,
  APPROVAL_NAMESPACE,
  SignerRole,
  type RegisteredSigner,
  type VerifiedRegistry,
} from "./registry.js";
import { verifySshsig } from "./sshsig.js";
import {
  ledgerFinding,
  ledgerPayloadOf,
  LedgerCode,
  parseLedger,
  recordIdOf,
  type LedgerBatch,
  type LedgerFinding,
  type SigningMode,
  type VerifiedLedger,
  type VerifiedRecord,
} from "./ledger.js";

/**
 * Verifies every batch of the ledger against the registry (#1467): its signature in the approval
 * namespace (with the touch under a hardware policy), a signer that is an approver, the registry it is
 * bound to, each record id recomputed, each chain's predecessors present for the same item, and the cutoff
 * of a retired key. A batch that does not verify counts for nothing: its items fall back to what they had.
 */

interface BatchProblem {
  code: LedgerCode;
  message: string;
}

/** What is wrong with the signer itself: unknown, no approver, or revoked before this batch. */
function signerProblem(
  batch: LedgerBatch,
  signer: RegisteredSigner | undefined,
): BatchProblem | undefined {
  if (signer === undefined)
    return {
      code: LedgerCode.UnknownSigner,
      message: "signed by a key no registered signer holds",
    };
  if (signer.role !== SignerRole.Approver)
    return {
      code: LedgerCode.WrongRole,
      message: `signed by ${signer.id}, who is not an approver`,
    };
  // a revoked key may not sign anew (what it signed before stays in the chains, stale); the batch's own
  // timestamp is the only clock there is, so an item's retirement by a revoked key is also refused in deriveStates
  if (
    signer.status === "revoked" &&
    signer.revokedAt !== undefined &&
    batch.timestamp > signer.revokedAt
  )
    return {
      code: LedgerCode.Revoked,
      message: `signed by ${signer.id}, whose key was revoked before this batch`,
    };
  return undefined;
}

/** Why a batch does not count; none when it does. */
function batchProblem(
  batch: LedgerBatch,
  signer: RegisteredSigner | undefined,
  registry: VerifiedRegistry,
  mode: SigningMode,
): BatchProblem | undefined {
  const own = signerProblem(batch, signer);
  if (own !== undefined || signer === undefined) return own;
  if (batch.registryGenesisHash !== registry.genesisHash)
    return { code: LedgerCode.WrongRegistry, message: "bound to another registry" };
  const checked = verifySshsig(batch.signature, ledgerPayloadOf(batch), {
    namespace: APPROVAL_NAMESPACE,
    requireUserPresence: mode === "hardware",
  });
  if (!checked.ok || checked.key.fingerprint !== batch.signer)
    return {
      code: LedgerCode.SignatureInvalid,
      message: checked.ok
        ? "the signature is another key's"
        : `the signature does not verify (${checked.reason})`,
    };
  if (mode === "hardware" && !signer.key.hardware)
    return {
      code: LedgerCode.SignatureLevel,
      message: `the policy requires a hardware key; ${signer.id} signed with a software key`,
    };
  return undefined;
}

/** The entries of a batch whose record id is not the one their content gives. */
function forgedIds(batch: LedgerBatch): LedgerFinding[] {
  return batch.entries
    .filter((entry) => entry.recordId !== recordIdOf(batch.batchId, entry))
    .map((entry) =>
      ledgerFinding(
        LedgerCode.RecordId,
        `batch ${batch.batchId}: the record id of ${entry.itemId} is not the one its content gives`,
        { batchId: batch.batchId, itemId: entry.itemId },
      ),
    );
}

/** The batches a retired key signed after its retirement: they are refused. */
function checkCutoffs(
  batches: readonly LedgerBatch[],
  registry: VerifiedRegistry,
  findings: LedgerFinding[],
): ReadonlySet<string> {
  const refused = new Set<string>();
  for (const signer of registry.signers.values()) {
    if (signer.status !== "retired") continue;
    // no cutoff recorded: nothing says which batches were there first, so none of the key's counts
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
    // the digest does not say which batch is new, so the batches past the longest file-order prefix
    // that matches it are refused — and all of the key's, when no prefix does
    let matched = -1;
    for (let at = 0; at <= signed.length; at += 1)
      if (
        cutoffDigestOf(signed.slice(0, at).map((one) => one.batchId)) === signer.ledgerCutoffDigest
      )
        matched = at;
    for (const batch of matched < 0 ? signed : signed.slice(matched)) {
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

function checkChains(
  records: ReadonlyMap<string, VerifiedRecord>,
  findings: LedgerFinding[],
): void {
  for (const { entry, batch } of records.values())
    for (const previous of entry.previousRecordIds) {
      const named = records.get(previous);
      if (named?.entry.itemId === entry.itemId) continue;
      findings.push(
        ledgerFinding(
          LedgerCode.ChainBroken,
          `batch ${batch.batchId}: the record of ${entry.itemId} replaces ${previous}, which is no record of that item`,
          { batchId: batch.batchId, itemId: entry.itemId, recordId: entry.recordId },
        ),
      );
    }
}

/** Verifies `approvals.jsonl` against the registry under the policy's signature level. */
export function verifyLedger(
  text: string,
  registry: VerifiedRegistry,
  mode: SigningMode = "hardware",
): VerifiedLedger {
  const parsed = parseLedger(text);
  const findings = [...parsed.findings];
  const broken = registry.findings.find((one) => one.severity === "error");
  if (broken !== undefined)
    return {
      batches: [],
      records: new Map(),
      findings: [
        ...findings,
        ledgerFinding(
          LedgerCode.WrongRegistry,
          `the signers' registry does not verify, so no approval counts: ${broken.message}`,
        ),
      ],
    };
  const byFingerprint = new Map<string, RegisteredSigner>(
    [...registry.signers.values()].map((signer) => [signer.key.fingerprint, signer]),
  );
  const good: LedgerBatch[] = [];
  const records = new Map<string, VerifiedRecord>();
  for (const batch of parsed.batches) {
    const signer = byFingerprint.get(batch.signer);
    const problem = batchProblem(batch, signer, registry, mode);
    const forged = problem === undefined ? forgedIds(batch) : [];
    if (problem !== undefined)
      findings.push(
        ledgerFinding(problem.code, `batch ${batch.batchId}: ${problem.message}`, {
          batchId: batch.batchId,
        }),
      );
    findings.push(...forged);
    if (problem !== undefined || forged.length > 0 || signer === undefined) continue;
    good.push(batch);
    for (const entry of batch.entries) records.set(entry.recordId, { entry, batch, signer });
  }
  const refused = checkCutoffs(good, registry, findings);
  const kept = new Map([...records].filter(([, one]) => !refused.has(one.batch.batchId)));
  checkChains(kept, findings);
  return { batches: good.filter((batch) => !refused.has(batch.batchId)), records: kept, findings };
}
