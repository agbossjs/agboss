/**
 * #1467 / #1466 decision 97 — the hardware ratchet of the signed registry: it engages with a hardware genesis or a
 * `require-hardware` record, and from there `gates.yaml` cannot lower it.
 */
import { describe, expect, it } from "vitest";
import { batchFingerprintOf, LedgerCode, parseLedger } from "../../src/trust/ledger.js";
import { beforeRatchetOf } from "../../src/trust/ledger-cutoffs.js";
import { verifyLedger } from "../../src/trust/ledger-verify.js";
import { cutoffDigestOf, RegistryCode, SignerRole } from "../../src/trust/registry.js";
import { verifyRegistry } from "../../src/trust/registry-verify.js";
import {
  TestLedger,
  TestRegistry,
  hardwareSigner,
  must,
  itemOf,
  softwareSigner,
  type TestSigner,
} from "./support.js";

const hashOf = (letter: string): string => letter.repeat(64);
const approver = (one: TestSigner) => ({
  id: one.id,
  publicKey: one.line,
  role: SignerRole.Approver,
  kind: "ssh-key" as const,
});
const check = (registry: TestRegistry, mode: "hardware" | "ssh-key" | "none" = "ssh-key") =>
  verifyRegistry(registry.text, { genesisHash: registry.genesisHash }, mode);
const codes = (findings: readonly { code: string; severity: string }[]) =>
  findings.filter((one) => one.severity === "error").map((one) => one.code);

/** A registry that began with a software key: `root` (software) and `alice` (hardware) are both approvers. */
function softwareStart() {
  const root = softwareSigner("root");
  const hw = hardwareSigner("alice");
  const registry = new TestRegistry(root);
  registry.add(root, hw);
  return { root, hw, registry, ledger: new TestLedger(registry) };
}

/** `by` retires `who`, pinning the batches `who` had signed. */
const retire = (
  registry: TestRegistry,
  by: TestSigner,
  who: TestSigner,
  signed: readonly string[] = [],
) =>
  registry.append(by, {
    op: "retire",
    signer: approver(who),
    ledgerCutoffDigest: cutoffDigestOf(signed),
    timestamp: "2026-01-03T00:00:00Z",
  });

/** `by` requires hardware, pinning the batches the ledger held. */
const require = (registry: TestRegistry, by: TestSigner, held?: readonly string[]) =>
  registry.append(by, {
    op: "require-hardware",
    signer: approver(by),
    ...(held === undefined ? {} : { ledgerCutoffDigest: cutoffDigestOf(held) }),
    timestamp: "2026-01-04T00:00:00Z",
  });

describe("a hardware genesis", () => {
  it("engages the ratchet at record 0, and a software approver added after is refused in every mode", () => {
    const hw = hardwareSigner("alice");
    const registry = new TestRegistry(hw);
    registry.add(hw, softwareSigner("sam"));
    for (const mode of ["hardware", "ssh-key", "none"] as const) {
      const result = check(registry, mode);
      expect(result.hardwareSince).toBe(0);
      expect(codes(result.findings)).toEqual([RegistryCode.SoftwareApprover]);
      expect(result.signers.has("sam")).toBe(false);
    }
  });

  it("lets a software attester or custodian in: they sign neither the registry nor the approvals", () => {
    const hw = hardwareSigner("alice");
    const registry = new TestRegistry(hw);
    registry.add(hw, softwareSigner("ci"), SignerRole.Attester);
    registry.add(hw, softwareSigner("vault"), SignerRole.Custodian);
    expect(check(registry, "ssh-key").findings).toEqual([]);
  });

  it("asks the touch of every record whatever the policy says", () => {
    const hw = hardwareSigner("alice");
    const lazy = hardwareSigner("lazy", 0x00);
    const registry = new TestRegistry(hw);
    registry.add(hw, lazy);
    registry.add(lazy, hardwareSigner("late"));
    const result = check(registry, "none");
    expect(codes(result.findings)).toEqual([RegistryCode.Signature]);
    expect(result.findings[0]?.seq).toBe(2);
  });

  it("holds the ledger to the touch though gates.yaml says none", () => {
    const hw = hardwareSigner("alice");
    const registry = new TestRegistry(hw);
    const lazy = hardwareSigner("lazy", 0x00);
    registry.add(hw, lazy);
    const ledger = new TestLedger(registry);
    const touched = ledger.sign(hw, [itemOf("case:s/a", hashOf("a"))]);
    const untouched = ledger.sign(lazy, [itemOf("case:s/b", hashOf("b"))]);
    // the registry's own record 1 was signed with the touch; the lazy key's batch is not
    const verified = verifyRegistry(
      registry.text,
      { genesisHash: registry.genesisHash },
      "ssh-key",
    );
    const result = verifyLedger(ledger.text, verified, "none");
    expect(result.batches.map((one) => one.batchId)).toEqual([touched]);
    expect(result.findings.map((one) => one.batchId)).toEqual([untouched]);
    expect(result.findings.map((one) => one.code)).toEqual([LedgerCode.SignatureInvalid]);
  });
});

describe("require-hardware", () => {
  /** `root` retired, `alice` the one approver left, the ratchet engaged by `alice` over `held`. */
  function ratcheted(held: readonly string[] = []) {
    const { root, hw, registry, ledger } = softwareStart();
    retire(registry, hw, root);
    require(registry, hw, held);
    return { root, hw, registry, ledger };
  }

  it("engages the ratchet at its own record, with the cutoff it pinned", () => {
    const result = check(ratcheted(["x"]).registry);
    expect(result.findings).toEqual([]);
    expect(result.hardwareSince).toBe(3);
    expect(result.hardwareCutoffDigest).toBe(cutoffDigestOf(["x"]));
  });

  it("never lowers what the policy asks: a policy at hardware holds the records before the ratchet to the touch too", () => {
    const result = check(ratcheted().registry, "hardware");
    expect(codes(result.findings)).toContain(RegistryCode.NotApprover);
    expect(result.findings.filter((one) => one.seq === 0)).not.toEqual([]);
  });

  it("is refused while an active software approver is left, naming it", () => {
    const { root, hw, registry } = softwareStart();
    require(registry, hw, []);
    const result = check(registry);
    expect(codes(result.findings)).toEqual([RegistryCode.HardwareRatchet]);
    expect(result.findings[0]?.message).toContain(root.id);
  });

  it("is refused with no cutoff", () => {
    const { root, hw, registry } = softwareStart();
    retire(registry, hw, root);
    require(registry, hw);
    expect(codes(check(registry).findings)).toEqual([RegistryCode.HardwareCutoff]);
  });

  it("is refused in the name of a key that is not its signer", () => {
    const { root, hw, registry } = softwareStart();
    retire(registry, hw, root);
    registry.append(hw, {
      op: "require-hardware",
      signer: approver(softwareSigner("someone")),
      ledgerCutoffDigest: cutoffDigestOf([]),
      timestamp: "2026-01-04T00:00:00Z",
    });
    expect(codes(check(registry).findings)).toEqual([RegistryCode.HardwareRatchet]);
  });

  it("is refused where the registry already requires hardware", () => {
    const { registry, hw } = ratcheted();
    require(registry, hw, []);
    expect(codes(check(registry).findings)).toEqual([RegistryCode.HardwareRatchet]);
  });

  it("lets no software approver join after it", () => {
    const { hw, registry } = ratcheted();
    registry.add(hw, softwareSigner("sam"));
    expect(codes(check(registry).findings)).toEqual([RegistryCode.SoftwareApprover]);
  });

  it("must be signed with the touch", () => {
    const { root, hw, registry } = softwareStart();
    const untouched = hardwareSigner("untouched", 0x00);
    registry.add(hw, untouched);
    retire(registry, hw, root);
    retire(registry, untouched, hw);
    require(registry, untouched, []);
    expect(codes(check(registry).findings)).toContain(RegistryCode.Signature);
  });

  it("before the cutoff a software batch counts; after it a batch with no touch is refused whatever the policy says", () => {
    const { root, hw, registry, ledger } = softwareStart();
    const kept = ledger.sign(root, [itemOf("case:s/a", hashOf("a"))]);
    const lazy = hardwareSigner("lazy", 0x00);
    registry.add(hw, lazy);
    retire(registry, hw, root, ledger.fingerprints(kept));
    require(registry, hw, ledger.fingerprints(kept));
    const touched = ledger.sign(hw, [itemOf("case:s/b", hashOf("b"))]);
    const untouched = ledger.sign(lazy, [itemOf("case:s/c", hashOf("c"))]);
    const result = verifyLedger(ledger.text, check(registry, "none"), "none");
    expect(result.batches.map((one) => one.batchId)).toEqual([kept, touched]);
    expect(result.findings.map((one) => one.batchId)).toEqual([untouched]);
    expect(result.findings.map((one) => one.code)).toEqual([LedgerCode.SignatureInvalid]);
  });

  it("a software batch before the cutoff is held to what the policy asks, which the ratchet cannot lower", () => {
    const { root, hw, registry, ledger } = softwareStart();
    const kept = ledger.sign(root, [itemOf("case:s/a", hashOf("a"))]);
    retire(registry, hw, root, ledger.fingerprints(kept));
    require(registry, hw, ledger.fingerprints(kept));
    const verified = check(registry, "ssh-key");
    expect(verifyLedger(ledger.text, verified, "ssh-key").records.size).toBe(1);
    const strict = verifyLedger(ledger.text, verified, "hardware");
    expect(strict.records.size).toBe(0);
    expect(strict.findings.map((one) => one.code)).toEqual([LedgerCode.SignatureLevel]);
  });

  it("the cutoff names batches that verify at the policy's level: a line that does not is no part of it", () => {
    const { root, hw, registry, ledger } = softwareStart();
    const kept = ledger.sign(root, [itemOf("case:s/a", hashOf("a"))]);
    retire(registry, hw, root, ledger.fingerprints(kept));
    require(registry, hw, ledger.fingerprints(kept));
    // a forged line (no signer holds it) among the old ones does not move the cutoff past a batch it names
    const stranger = softwareSigner("stranger");
    const forged = ledger.sign(stranger, [itemOf("case:s/x", hashOf("x"))]);
    const late = ledger.sign(hw, [itemOf("case:s/b", hashOf("b"))]);
    const lazy = ledger.sign(softwareSigner("sam"), [itemOf("case:s/c", hashOf("c"))]);
    const result = verifyLedger(ledger.text, check(registry, "ssh-key"), "ssh-key");
    expect(result.batches.map((one) => one.batchId)).toEqual([kept, late]);
    expect(result.findings.map((one) => one.batchId)).toEqual([forged, lazy]);
  });

  it("a cutoff that matches no prefix holds every batch to the touch, the old ones included", () => {
    const { root, hw, registry, ledger } = softwareStart();
    const first = ledger.sign(root, [itemOf("case:s/a", hashOf("a"))]);
    retire(registry, hw, root, ledger.fingerprints(first));
    require(registry, hw, ["a batch that was never there"]);
    const result = verifyLedger(ledger.text, check(registry, "none"), "none");
    expect(result.findings.map((one) => one.code)).toEqual([LedgerCode.SignatureLevel]);
    expect(result.records.size).toBe(0);
  });
});

describe("the ratchet names batches by content, never by id (#1467)", () => {
  function ratchetedOver() {
    const { root, hw, registry, ledger } = softwareStart();
    const kept = ledger.sign(root, [itemOf("case:s/a", hashOf("a"))]);
    retire(registry, hw, root, ledger.fingerprints(kept));
    require(registry, hw, ledger.fingerprints(kept));
    return { root, hw, registry, ledger, kept };
  }

  it("a batch that reuses an early batch's id is not early: only the fingerprint the cutoff pinned is", () => {
    const { root, registry, ledger, kept } = ratchetedOver();
    ledger.sign(root, [itemOf("case:s/evil", hashOf("e"))], "2026-02-02T00:00:00Z", kept);
    const [early, forged] = parseLedger(ledger.text).batches;
    const early1 = beforeRatchetOf([must(early), must(forged)], check(registry, "ssh-key"));
    expect(early1.has(batchFingerprintOf(must(early)))).toBe(true);
    expect(early1.has(batchFingerprintOf(must(forged)))).toBe(false);
  });

  it("a ledger with two batches of one id is refused whole: neither line counts", () => {
    const { root, registry, ledger, kept } = ratchetedOver();
    ledger.sign(root, [itemOf("case:s/evil", hashOf("e"))], "2026-02-02T00:00:00Z", kept);
    const result = verifyLedger(ledger.text, check(registry, "ssh-key"), "ssh-key");
    expect(result.batches.map((one) => one.batchId)).toEqual([]);
    expect(result.records.size).toBe(0);
    expect(result.findings.map((one) => one.code)).toContain(LedgerCode.Malformed);
  });
});
