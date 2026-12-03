import { publicKeyOfLine, type SshPublicKey } from "./ssh-key.js";
import { addSigner, holderOf, leaveSigner, report, type Chain } from "./registry-chain.js";
import { verifySshsig } from "./sshsig.js";
import {
  parseRegistry,
  registryFinding,
  registryPayloadOf,
  registryRecordHash,
  genesisHashOf,
  RegistryCode,
  SIGNERS_NAMESPACE,
  SignerRole,
  type RegistryPin,
  type RegistryRecord,
  type VerifiedRegistry,
} from "./registry.js";

/**
 * Verifies a registry chain offline (#1467): contiguous sequence numbers, each record bound to the previous
 * one and to the genesis hash, each signed in the right namespace by a key that was an active approver just
 * before it, a `revoke` that deals with every signer the revoked key added — and the pin.
 */

/** The links of a record to the chain: its place, its predecessor and the registry it is bound to. */
function checkLinks(record: RegistryRecord, at: number, chain: Chain): void {
  const before = chain.records[at - 1];
  if (record.seq !== at)
    report(
      chain,
      RegistryCode.Sequence,
      `record ${String(at)} has sequence ${String(record.seq)}`,
      at,
    );
  const previous = before === undefined ? null : registryRecordHash(before);
  if (record.previous !== previous)
    report(
      chain,
      RegistryCode.Chain,
      `record ${String(at)} is not chained to the record before it`,
      at,
    );
  if (record.registryGenesisHash !== (at === 0 ? null : chain.genesisHash))
    report(chain, RegistryCode.Chain, `record ${String(at)} is bound to another registry`, at);
  if ((at === 0) !== (record.op === "genesis"))
    report(
      chain,
      RegistryCode.Malformed,
      `record ${String(at)}: "genesis" is the first record and only it`,
      at,
    );
}

/** Why a record's signing key may not sign it; none when it may. */
function approverProblem(record: RegistryRecord, at: number, chain: Chain, key: SshPublicKey) {
  if (at === 0)
    return record.signer.role === SignerRole.Approver
      ? undefined
      : "the first record names an approver";
  const holder = holderOf(chain, key.fingerprint);
  return holder?.role === SignerRole.Approver && holder.status === "active"
    ? undefined
    : `record ${String(at)} is signed by a key that is not an active approver`;
}

/** Who signed a record, whether they may, and whether the signature is theirs. */
function checkSigner(record: RegistryRecord, at: number, subject: SshPublicKey, chain: Chain) {
  const signedBy = holderOf(chain, record.signedBy)?.key;
  const signingKey = at === 0 ? subject : signedBy;
  if (signingKey === undefined) {
    const who = `record ${String(at)} is signed by a key no registered approver holds`;
    report(chain, RegistryCode.NotApprover, who, at);
    return;
  }
  const problem = approverProblem(record, at, chain, signingKey);
  if (problem !== undefined) report(chain, RegistryCode.NotApprover, problem, at);
  const checked = verifySshsig(record.signature, registryPayloadOf(record), {
    namespace: SIGNERS_NAMESPACE,
  });
  if (
    !checked.ok ||
    checked.key.fingerprint !== signingKey.fingerprint ||
    record.signedBy !== signingKey.fingerprint
  ) {
    const why = checked.ok ? "another key" : checked.reason;
    report(
      chain,
      RegistryCode.Signature,
      `record ${String(at)}: the signature does not verify (${why})`,
      at,
    );
  }
}

function verifyRecord(record: RegistryRecord, at: number, chain: Chain): void {
  const before = chain.findings.length;
  checkLinks(record, at, chain);
  const subject = publicKeyOfLine(record.signer.publicKey);
  if (subject === undefined) {
    report(
      chain,
      RegistryCode.Malformed,
      `record ${String(at)} names a key this verifier does not accept`,
      at,
    );
    return;
  }
  checkSigner(record, at, subject, chain);
  // a record whose link, signer or signature failed changes nobody's standing
  if (chain.findings.slice(before).some((one) => one.severity === "error")) return;
  if (record.op === "genesis" || record.op === "add") addSigner(record, at, subject, chain);
  else leaveSigner(record, at, subject, chain);
}

/** The pin: the first record is the pinned root, and the chain reaches the pinned sequence. */
function checkPin(chain: Chain, pin: RegistryPin): void {
  const last = chain.records.at(-1);
  if (pin.genesisHash === undefined)
    chain.findings.push(
      registryFinding(
        RegistryCode.Unpinned,
        "the registry's first record is pinned nowhere (AGBOSS_SIGNERS_ROOT): a registry rewritten whole cannot be told from the original",
        undefined,
        "warning",
      ),
    );
  else if (pin.genesisHash !== chain.genesisHash)
    report(
      chain,
      RegistryCode.RootMismatch,
      `the registry's first record (${chain.genesisHash}) is not the pinned root (${pin.genesisHash})`,
      0,
    );
  if (pin.minimumSequence !== undefined && (last?.seq ?? -1) < pin.minimumSequence)
    chain.findings.push(
      registryFinding(
        RegistryCode.Rollback,
        `the registry ends at sequence ${String(last?.seq ?? -1)}, below the pinned minimum ${String(pin.minimumSequence)}`,
        last?.seq,
      ),
    );
}

/** Verifies `signers.jsonl` offline: the chain, the signatures, the pin. */
export function verifyRegistry(text: string, pin: RegistryPin = {}): VerifiedRegistry {
  const parsed = parseRegistry(text);
  const first = parsed.records[0];
  if (first === undefined)
    return {
      records: [],
      genesisHash: undefined,
      signers: new Map(),
      findings: [
        ...parsed.findings,
        registryFinding(RegistryCode.Empty, "signers.jsonl holds no record"),
      ],
    };
  const chain: Chain = {
    records: parsed.records,
    genesisHash: genesisHashOf(first),
    signers: new Map(),
    byFingerprint: new Map(),
    findings: [...parsed.findings],
  };
  checkPin(chain, pin);
  parsed.records.forEach((record, at) => {
    verifyRecord(record, at, chain);
  });
  return {
    records: chain.records,
    genesisHash: chain.genesisHash,
    signers: chain.signers,
    findings: chain.findings,
  };
}
