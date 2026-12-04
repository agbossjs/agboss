import { publicKeyOfLine, type SshPublicKey } from "./ssh-key.js";
import { report, type Chain } from "./registry-chain.js";
import type { SigningMode } from "./ledger.js";
import { RegistryCode, SignerRole, type RegistryRecord } from "./registry.js";

/**
 * The hardware ratchet of the registry (#1467, ADR-0038): from one record on, every record is signed by a
 * hardware approver with the touch and no software approver is added. It engages with a hardware genesis,
 * or with a `require-hardware` record that a hardware approver signs once no software approver is left.
 * It lives in the signed chain, so a `gates.yaml` lowered in a pull request to `ssh-key` or `none` does not
 * lower it.
 */

/** The record where the ratchet engages: a hardware genesis, else the first `require-hardware`; none otherwise. */
export function hardwareFromOf(records: readonly RegistryRecord[]): number | undefined {
  const first = records[0];
  if (first !== undefined && publicKeyOfLine(first.signer.publicKey)?.hardware === true) return 0;
  const at = records.findIndex((one) => one.op === "require-hardware");
  return at < 0 ? undefined : at;
}

/**
 * The level record `at` is signed at: from the ratchet on, hardware; before it, what the policy asked of
 * the whole chain while none engaged, and nothing once one did (a registry that moved to hardware keeps its history).
 */
export function levelOf(chain: Chain, at: number, mode: SigningMode): SigningMode {
  if (chain.hardwareSince === undefined) return mode;
  return at >= chain.hardwareSince ? "hardware" : "ssh-key";
}

/** A software approver may not join a registry that requires hardware. */
export function checkApproverLevel(
  record: RegistryRecord,
  at: number,
  subject: SshPublicKey,
  chain: Chain,
  level: SigningMode,
): void {
  if (level === "hardware" && record.signer.role === SignerRole.Approver && !subject.hardware)
    report(
      chain,
      RegistryCode.SoftwareApprover,
      `record ${String(at)} adds a software key as approver to a registry that requires hardware keys`,
      at,
    );
}

/** `require-hardware`: signed by the approver it names, once, with no active software approver left, with a cutoff. */
export function checkRequireHardware(
  record: RegistryRecord,
  at: number,
  subject: SshPublicKey,
  chain: Chain,
): void {
  if (subject.fingerprint !== record.signedBy)
    report(
      chain,
      RegistryCode.HardwareRatchet,
      `record ${String(at)} requires hardware in the name of a key that is not its signer`,
      at,
    );
  if (chain.hardwareSince !== at)
    report(
      chain,
      RegistryCode.HardwareRatchet,
      `record ${String(at)} requires hardware in a registry that already does`,
      at,
    );
  const software = [...chain.signers.values()].filter(
    (one) => one.role === SignerRole.Approver && one.status === "active" && !one.key.hardware,
  );
  if (software.length > 0)
    report(
      chain,
      RegistryCode.HardwareRatchet,
      `record ${String(at)} requires hardware while ${software.map((one) => one.id).join(", ")} still holds a software approver key: retire or revoke each first`,
      at,
    );
  if (record.ledgerCutoffDigest === undefined)
    report(
      chain,
      RegistryCode.HardwareCutoff,
      `record ${String(at)} requires hardware with no ledgerCutoffDigest`,
      at,
    );
}
