import {
  APPROVAL_NAMESPACE,
  SignerRole,
  type RegisteredSigner,
  type VerifiedRegistry,
} from "./registry.js";
import { beforeRatchetOf, checkCutoffs, duplicatedIdsOf } from "./ledger-cutoffs.js";
import { verifySshsig } from "./sshsig.js";
import {
  ledgerFinding,
  ledgerPayloadOf,
  LedgerCode,
  batchFingerprintOf,
  parseLedger,
  recordIdOf,
  surfaceHashOf,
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

/** What is wrong with the signer itself: no approver. A revoked key's batches are told by the cutoff the revocation pinned. */
function signerProblem(signer: RegisteredSigner): BatchProblem | undefined {
  return signer.role === SignerRole.Approver
    ? undefined
    : { code: LedgerCode.WrongRole, message: `signed by ${signer.id}, who is not an approver` };
}

/** Why a batch does not count; none when it does. */
function batchProblem(
  batch: LedgerBatch,
  signer: RegisteredSigner,
  registry: VerifiedRegistry,
  mode: SigningMode,
): BatchProblem | undefined {
  const own = signerProblem(signer);
  if (own !== undefined) return own;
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

/** The entries of a batch whose record id is not the one their content gives, or whose signed parts are not the surface they name. */
function forgedIds(batch: LedgerBatch): LedgerFinding[] {
  const forged = batch.entries
    .filter((entry) => entry.recordId !== recordIdOf(batch.batchId, entry))
    .map((entry) =>
      ledgerFinding(
        LedgerCode.RecordId,
        `batch ${batch.batchId}: the record id of ${entry.itemId} is not the one its content gives`,
        { batchId: batch.batchId, itemId: entry.itemId },
      ),
    );
  const diverging = batch.entries
    .filter((entry) => entry.parts !== undefined && surfaceHashOf(entry) !== entry.surfaceHash)
    .map((entry) =>
      ledgerFinding(
        LedgerCode.PartsMismatch,
        `batch ${batch.batchId}: the parts of ${entry.itemId} are not the surface its hash names`,
        { batchId: batch.batchId, itemId: entry.itemId },
      ),
    );
  return [...forged, ...diverging];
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

/** The signer of a batch when it counts; what is wrong with it otherwise. */
function judge(
  batch: LedgerBatch,
  signer: RegisteredSigner | undefined,
  registry: VerifiedRegistry,
  mode: SigningMode,
): { readonly problem: BatchProblem } | { readonly signer: RegisteredSigner } {
  if (signer === undefined)
    return {
      problem: {
        code: LedgerCode.UnknownSigner,
        message: "signed by a key no registered signer holds",
      },
    };
  const problem = batchProblem(batch, signer, registry, mode);
  return problem === undefined ? { signer } : { problem };
}

/** The signer of a batch that counts; none for one that does not, with its findings left in `findings`. */
function admit(
  batch: LedgerBatch,
  signer: RegisteredSigner | undefined,
  registry: VerifiedRegistry,
  mode: SigningMode,
  findings: LedgerFinding[],
): RegisteredSigner | undefined {
  const verdict = judge(batch, signer, registry, mode);
  if ("problem" in verdict) {
    findings.push(
      ledgerFinding(verdict.problem.code, `batch ${batch.batchId}: ${verdict.problem.message}`, {
        batchId: batch.batchId,
      }),
    );
    return undefined;
  }
  const forged = forgedIds(batch);
  findings.push(...forged);
  return forged.length > 0 ? undefined : verdict.signer;
}

/**
 * The batches the hardware ratchet leaves at the policy's level: its cutoff names batches that verify at that level
 * and that no key's cutoff refuses (the set `signers require-hardware` digests): a batch of a retired key past its
 * cutoff is no part of it.
 */
function ratchetEarlyOf(
  batches: readonly LedgerBatch[],
  byFingerprint: ReadonlyMap<string, RegisteredSigner>,
  registry: VerifiedRegistry,
  mode: SigningMode,
): ReadonlySet<string> {
  const atPolicy = batches.filter(
    (batch) =>
      "signer" in judge(batch, byFingerprint.get(batch.signer), registry, mode) &&
      forgedIds(batch).length === 0,
  );
  // Stryker disable next-line ArrayDeclaration: equivalent: the findings of this call are dropped, only the refused set is read
  const refused = checkCutoffs(atPolicy, registry, []);
  return beforeRatchetOf(
    atPolicy.filter((batch) => !refused.has(batch.batchId)),
    registry,
  );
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
  const early = ratchetEarlyOf(parsed.batches, byFingerprint, registry, mode);
  const duplicated = duplicatedIdsOf(parsed.batches, findings);
  for (const batch of parsed.batches) {
    if (duplicated.has(batch.batchId)) continue;
    const level: SigningMode =
      registry.hardwareSince === undefined || early.has(batchFingerprintOf(batch))
        ? mode
        : "hardware";
    const signer = admit(batch, byFingerprint.get(batch.signer), registry, level, findings);
    if (signer === undefined) continue;
    good.push(batch);
    for (const entry of batch.entries) records.set(entry.recordId, { entry, batch, signer });
  }
  const refused = checkCutoffs(good, registry, findings);
  const kept = new Map([...records].filter(([, one]) => !refused.has(one.batch.batchId)));
  checkChains(kept, findings);
  return { batches: good.filter((batch) => !refused.has(batch.batchId)), records: kept, findings };
}
