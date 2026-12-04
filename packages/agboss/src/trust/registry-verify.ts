import { publicKeyOfLine, type SshPublicKey } from "./ssh-key.js";
import { addSigner, holderOf, leaveSigner, report, type Chain } from "./registry-chain.js";
import { verifySshsig } from "./sshsig.js";
import { checkPin } from "./registry-pin.js";
import {
  checkApproverLevel,
  checkRequireHardware,
  hardwareFromOf,
  levelOf,
} from "./registry-ratchet.js";
import type { SigningMode } from "./ledger.js";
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

/** Under a hardware policy a registry record needs a hardware key too. */
function checkLevel(at: number, key: SshPublicKey, chain: Chain, mode: SigningMode): void {
  if (mode === "hardware" && !key.hardware)
    report(
      chain,
      RegistryCode.NotApprover,
      `record ${String(at)}: the policy requires a hardware key, and its signer's is a software key`,
      at,
    );
}

/** Whether the signature is the signing key's own, with the touch the level asks for. */
function checkSignature(
  record: RegistryRecord,
  at: number,
  key: SshPublicKey,
  chain: Chain,
  mode: SigningMode,
): void {
  const checked = verifySshsig(record.signature, registryPayloadOf(record), {
    namespace: SIGNERS_NAMESPACE,
    requireUserPresence: mode === "hardware",
  });
  if (
    checked.ok &&
    checked.key.fingerprint === key.fingerprint &&
    record.signedBy === key.fingerprint
  )
    return;
  const why = checked.ok ? "another key" : checked.reason;
  report(
    chain,
    RegistryCode.Signature,
    `record ${String(at)}: the signature does not verify (${why})`,
    at,
  );
}

/** The checks that hold of a signing key once it is found: its level and its signature. */
function checkKey(
  record: RegistryRecord,
  at: number,
  key: SshPublicKey,
  problem: string | undefined,
  chain: Chain,
  mode: SigningMode,
): void {
  if (problem !== undefined) report(chain, RegistryCode.NotApprover, problem, at);
  checkLevel(at, key, chain, mode);
  checkSignature(record, at, key, chain, mode);
}

/** Who signed a record, whether they may, and whether the signature is theirs. */
function checkSigner(
  record: RegistryRecord,
  at: number,
  subject: SshPublicKey,
  chain: Chain,
  mode: SigningMode,
) {
  if (at === 0) {
    // the first record signs itself: its signer must be an approver
    const problem =
      record.signer.role === SignerRole.Approver ? undefined : "the first record names an approver";
    checkKey(record, at, subject, problem, chain, mode);
    return;
  }
  const holder = holderOf(chain, record.signedBy);
  if (holder === undefined) {
    const who = `record ${String(at)} is signed by a key no registered approver holds`;
    report(chain, RegistryCode.NotApprover, who, at);
    return;
  }
  const problem =
    holder.role === SignerRole.Approver && holder.status === "active"
      ? undefined
      : `record ${String(at)} is signed by a key that is not an active approver`;
  checkKey(record, at, holder.key, problem, chain, mode);
}

function verifyRecord(record: RegistryRecord, at: number, chain: Chain, mode: SigningMode): void {
  const before = chain.findings.length;
  const level = levelOf(chain, at, mode);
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
  checkSigner(record, at, subject, chain, level);
  if (record.op === "add") checkApproverLevel(record, at, subject, chain, level);
  if (record.op === "require-hardware") checkRequireHardware(record, at, subject, chain);
  // a record whose link, signer or signature failed changes nobody's standing
  if (chain.findings.length > before) return;
  if (record.op === "genesis" || record.op === "add") addSigner(record, at, subject, chain);
  else if (record.op !== "require-hardware") leaveSigner(record, at, subject, chain);
}

/** Where the hardware ratchet engaged and the ledger cutoff it pinned. */
function ratchetOf(chain: Chain): Pick<VerifiedRegistry, "hardwareSince" | "hardwareCutoffDigest"> {
  if (chain.hardwareSince === undefined) return {};
  const record = chain.records[chain.hardwareSince];
  // Stryker disable next-line OptionalChaining: equivalent: the record at `hardwareSince` is there, the ratchet engaged at it
  const digest = record?.op === "require-hardware" ? record.ledgerCutoffDigest : undefined;
  return {
    hardwareSince: chain.hardwareSince,
    ...(digest === undefined ? {} : { hardwareCutoffDigest: digest }),
  };
}

/** Verifies `signers.jsonl` offline: the chain, the signatures, the pin. */
export function verifyRegistry(
  text: string,
  pin: RegistryPin = {},
  mode: SigningMode = "hardware",
): VerifiedRegistry {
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
    hardwareSince: hardwareFromOf(parsed.records),
  };
  checkPin(chain, pin);
  parsed.records.forEach((record, at) => {
    verifyRecord(record, at, chain, mode);
  });
  return {
    records: chain.records,
    genesisHash: chain.genesisHash,
    ...ratchetOf(chain),
    signers: chain.signers,
    findings: chain.findings,
  };
}
