import type { SshPublicKey } from "./ssh-key.js";
import {
  registryFinding,
  RegistryCode,
  type RegisteredSigner,
  type RegistryFinding,
  type RegistryRecord,
} from "./registry.js";

/**
 * The steps of a registry chain that change who may sign (#1467): a signer added, retired or revoked.
 * `registry-verify` walks the chain with them.
 */

/** The state of a walk down the chain. */
export interface Chain {
  readonly records: readonly RegistryRecord[];
  readonly genesisHash: string;
  readonly signers: Map<string, RegisteredSigner>;
  readonly byFingerprint: Map<string, string>;
  readonly findings: RegistryFinding[];
  /** Where the hardware ratchet engages (see `VerifiedRegistry.hardwareSince`); known before the walk. */
  readonly hardwareSince: number | undefined;
}

export const report = (chain: Chain, code: RegistryCode, message: string, at: number): void => {
  chain.findings.push(registryFinding(code, message, at));
};

export const holderOf = (chain: Chain, fingerprint: string): RegisteredSigner | undefined => {
  return [...chain.signers.values()].find((one) => one.key.fingerprint === fingerprint);
};

/** The cutoff a record pins, when it pins one. */
const cutoffOf = (digest: string | undefined): { readonly ledgerCutoffDigest?: string } =>
  digest === undefined ? {} : { ledgerCutoffDigest: digest };

/** `genesis` and `add`: a signer the registry does not hold yet. */
export function addSigner(
  record: RegistryRecord,
  at: number,
  subject: SshPublicKey,
  chain: Chain,
): void {
  const { id } = record.signer;
  if (chain.signers.has(id) || chain.byFingerprint.has(subject.fingerprint)) {
    report(
      chain,
      RegistryCode.Duplicate,
      `record ${String(at)} adds a signer or a key the registry already holds`,
      at,
    );
    return;
  }
  chain.signers.set(id, {
    id,
    role: record.signer.role,
    key: subject,
    status: "active",
    addedBy: record.signedBy,
  });
  chain.byFingerprint.set(subject.fingerprint, id);
}

/** Every signer `held`'s key added that the revoking record neither revokes nor keeps. */
function undealtWith(record: RegistryRecord, held: RegisteredSigner, chain: Chain): string[] {
  const dealt = new Set(record.coRevoke);
  // Stryker disable next-line ArrayDeclaration: equivalent: a stray name in the set matches no signer
  for (const id of record.reaffirm ?? []) dealt.add(id);
  return [...chain.signers.values()]
    .filter((one) => one.addedBy === held.key.fingerprint && one.id !== held.id)
    .filter((one) => one.status !== "revoked" && !dealt.has(one.id))
    .map((one) => one.id);
}

/** `revoke`: the signer and each one revoked with it leave, each with the cutoff the record pins for it. */
function revokeSigner(
  record: RegistryRecord,
  at: number,
  held: RegisteredSigner,
  chain: Chain,
): void {
  const missing = undealtWith(record, held, chain);
  if (missing.length > 0)
    report(
      chain,
      RegistryCode.CoRevoke,
      `record ${String(at)} revokes a key that added ${missing.join(", ")}: co-revoke or reaffirm each`,
      at,
    );
  chain.signers.set(held.id, {
    ...held,
    status: "revoked",
    revokedAt: record.timestamp,
    ...cutoffOf(record.ledgerCutoffDigest),
  });
  // Stryker disable next-line ArrayDeclaration: equivalent: a name that is no signer is skipped by the lookup below
  for (const co of record.coRevoke ?? []) {
    const other = chain.signers.get(co);
    if (other !== undefined)
      chain.signers.set(co, {
        ...other,
        status: "revoked",
        revokedAt: record.timestamp,
        ...cutoffOf(record.coRevokedCutoffs?.[co]),
      });
  }
}

/** `retire` and `revoke`: a change of what a held signer may do. */
export function leaveSigner(
  record: RegistryRecord,
  at: number,
  subject: SshPublicKey,
  chain: Chain,
): void {
  const held = chain.signers.get(record.signer.id);
  if (held?.key.fingerprint !== subject.fingerprint) {
    report(
      chain,
      RegistryCode.UnknownSigner,
      `record ${String(at)} ${record.op}s a signer the registry does not hold`,
      at,
    );
    return;
  }
  if (record.op === "retire") {
    // the cutoff is checked against the ledger, which holds the batches it counts (verifyLedger)
    if (record.ledgerCutoffDigest === undefined)
      report(
        chain,
        RegistryCode.Cutoff,
        `record ${String(at)} retires a signer with no ledgerCutoffDigest`,
        at,
      );
    chain.signers.set(held.id, {
      ...held,
      status: "retired",
      ...cutoffOf(record.ledgerCutoffDigest),
    });
    return;
  }
  revokeSigner(record, at, held, chain);
}
