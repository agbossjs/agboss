import { canonicalJson, sha256Hex, withoutKey } from "./canonical.js";
import type { SshPublicKey } from "./ssh-key.js";

/**
 * The signers' registry (#1467, ADR-0038): `signers.jsonl`, an append-only chain in the repository, each
 * record after the first signed by an approver the registry already holds (SSHSIG namespace
 * `agboss.signers.v1`). The fingerprint of the first record — `registryGenesisHash` — is pinned outside
 * the repository, so a registry rewritten whole is told from the original. `retire` is a rotation: lines
 * the key signs after it are refused (`ledgerCutoffDigest`), what it signed before stays valid. `revoke`
 * is for a compromised key: its active approvals turn stale and the record must co-revoke or reaffirm every
 * signer the key added. The registry is strictly linear: no union merge. `registry-verify` checks it.
 */

export const SIGNERS_NAMESPACE = "agboss.signers.v1";
export const APPROVAL_NAMESPACE = "agboss.approval.v1";

/** What a signer may do: an approver signs approvals, policy and registry records; a custodian the holdout; an attester only builds and eval caches. */
export enum SignerRole {
  Approver = "approver",
  Custodian = "custodian",
  Attester = "attester",
}

/** The kind of signer: a key now; OIDC workflow identities are left room for. */
export type SignerKind = "ssh-key";

/** One signer of the registry, as a record names it. */
export interface RegistrySigner {
  /** A stable name of the person or the CI job; unique in the registry. */
  readonly id: string;
  /** The OpenSSH public key line. */
  readonly publicKey: string;
  readonly role: SignerRole;
  readonly kind: SignerKind;
}

export type RegistryOp = "genesis" | "add" | "retire" | "revoke" | "require-hardware";

/** What a new record is made of before it is signed. */
export interface NewRegistryRecord {
  readonly op: RegistryOp;
  /** The signer added, retired or revoked (the first approver for `genesis`; the signing approver itself for `require-hardware`). */
  readonly signer: RegistrySigner;
  readonly timestamp: string;
  /**
   * `retire` and `revoke`: the digest of the batch ids the key had signed; a later line by it changes the digest.
   * `require-hardware`: the digest of every batch id the ledger held, in file order — what comes after needs a hardware key.
   */
  readonly ledgerCutoffDigest?: string;
  /** `revoke`: the signers the revoked key added, each either revoked too or kept. */
  readonly coRevoke?: readonly string[];
  readonly reaffirm?: readonly string[];
  /** `revoke`: for each co-revoked signer (by id) the digest of the batch ids it had signed. */
  readonly coRevokedCutoffs?: Readonly<Record<string, string>>;
}

/** What a record signature covers. */
export interface RegistryPayload extends NewRegistryRecord {
  readonly seq: number;
  /** The hash of the previous record's whole line; `null` for the first. */
  readonly previous: string | null;
  /** `registryGenesisHash` of the chain this record belongs to; `null` in the first record. */
  readonly registryGenesisHash: string | null;
  /** The fingerprint of the approver key that signed this record. */
  readonly signedBy: string;
}

/** One line of `signers.jsonl`. */
export interface RegistryRecord extends RegistryPayload {
  /** The armored SSH signature over `registryPayloadOf(record)`. */
  readonly signature: string;
}

/** The canonical text a record's signature covers (a record's own `signature` left out). */
export const registryPayloadOf = (record: RegistryPayload | RegistryRecord): string =>
  canonicalJson(withoutKey(record, "signature"));

/** The hash chained from a record to the next: of its whole line. */
export const registryRecordHash = (record: RegistryRecord): string =>
  sha256Hex(canonicalJson(record));

/** `registryGenesisHash`: the fingerprint of the first record, signature left out so it does not depend on the signing run. */
export const genesisHashOf = (first: RegistryRecord): string => sha256Hex(registryPayloadOf(first));

/** The cutoff a `retire` pins: the digest of the batch ids the key had signed. */
export const cutoffDigestOf = (batchIds: readonly string[]): string =>
  sha256Hex(canonicalJson([...batchIds].sort()));

/** Stable codes of what a verification finds. */
export enum RegistryCode {
  Empty = "signers.registry-empty",
  Malformed = "signers.record-malformed",
  Sequence = "signers.sequence-broken",
  Chain = "signers.chain-broken",
  Signature = "signers.signature-invalid",
  NotApprover = "signers.signed-by-no-approver",
  Unpinned = "signers.root-unpinned",
  RootMismatch = "signers.root-mismatch",
  Rollback = "signers.rollback",
  NotAppended = "signers.registry-not-appended",
  Duplicate = "signers.duplicate-signer",
  UnknownSigner = "signers.unknown-signer",
  CoRevoke = "signers.revoke-incomplete",
  Cutoff = "signers.retire-cutoff-missing",
  HardwareCutoff = "signers.hardware-cutoff-missing",
  HardwareRatchet = "signers.hardware-ratchet-invalid",
  SoftwareApprover = "signers.approver-not-hardware",
}

/** One thing a verification found: a code, the record's sequence number where there is one, and a message with no value. */
export interface RegistryFinding {
  readonly code: RegistryCode;
  readonly seq?: number;
  readonly message: string;
  /** A warning does not fail the gate; an error does. */
  readonly severity: "error" | "warning";
}

export const registryFinding = (
  code: RegistryCode,
  message: string,
  seq?: number,
  severity: "error" | "warning" = "error",
): RegistryFinding => ({
  code,
  message: `[${code}] ${message}`,
  severity,
  ...(seq === undefined ? {} : { seq }),
});

/** A signer as the verified chain leaves it. */
export interface RegisteredSigner {
  readonly id: string;
  readonly role: SignerRole;
  readonly key: SshPublicKey;
  readonly status: "active" | "retired" | "revoked";
  /** The fingerprint of the key that added it. */
  readonly addedBy: string;
  /** `retired` or `revoked`: the cutoff the registry pinned. */
  readonly ledgerCutoffDigest?: string;
  /** `revoked`: the timestamp of the revoking record. */
  readonly revokedAt?: string;
}

/** The registry after its chain was verified. */
export interface VerifiedRegistry {
  readonly records: readonly RegistryRecord[];
  readonly genesisHash: string | undefined;
  /**
   * The sequence number from which the registry requires hardware keys (a hardware genesis, or a `require-hardware`
   * record) — never lowered by `gates.yaml`; `undefined` while it holds software keys only.
   */
  readonly hardwareSince?: number;
  /** `require-hardware`: the digest of the batch ids the ledger held then; none for a hardware genesis. */
  readonly hardwareCutoffDigest?: string;
  readonly signers: ReadonlyMap<string, RegisteredSigner>;
  readonly findings: readonly RegistryFinding[];
}

/** What a verification is held to besides the chain. */
export interface RegistryPin {
  /** `AGBOSS_SIGNERS_ROOT`: the first record's fingerprint, pinned outside the repository. */
  readonly genesisHash?: string;
  /** CI: a registry with no pinned root is an error, not a warning. */
  readonly requirePin?: boolean;
  /** the sequence of `AGBOSS_SIGNERS_CHECKPOINT`: the registry must reach at least this sequence number. */
  readonly minimumSequence?: number;
  /**
   * the record hash of `AGBOSS_SIGNERS_CHECKPOINT`: the hash of the record at the minimum sequence (`registryRecordHash`). The sequence
   * alone is no pin: a retired key can fork the chain and extend it to the same length.
   */
  readonly minimumHead?: string;
}

const isRecord = (value: unknown): value is RegistryRecord => {
  const record = value as Partial<RegistryRecord> | null;
  return (
    typeof record?.seq === "number" &&
    typeof record.signature === "string" &&
    typeof record.signer?.publicKey === "string"
  );
};

/** Reads `signers.jsonl`; a line that is not JSON of the record's shape is reported, never skipped. */
export function parseRegistry(text: string): {
  readonly records: readonly RegistryRecord[];
  readonly findings: readonly RegistryFinding[];
} {
  const records: RegistryRecord[] = [];
  const findings: RegistryFinding[] = [];
  text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .forEach((line, at) => {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        // not JSON: `value` stays undefined, and the line is reported below as no record
      }
      if (isRecord(value)) records.push(value);
      else
        findings.push(
          registryFinding(
            RegistryCode.Malformed,
            `line ${String(at + 1)} of signers.jsonl is not a registry record`,
            at,
          ),
        );
    });
  return { records, findings };
}

/** The payload to sign for the next record of a chain whose last record is `last` (none: the genesis). */
export function nextRegistryPayload(
  last: RegistryRecord | undefined,
  genesisHash: string | undefined,
  next: NewRegistryRecord,
  signedBy: string,
): RegistryPayload {
  return {
    seq: last === undefined ? 0 : last.seq + 1,
    previous: last === undefined ? null : registryRecordHash(last),
    registryGenesisHash: last === undefined ? null : (genesisHash ?? null),
    ...next,
    signedBy,
  };
}
