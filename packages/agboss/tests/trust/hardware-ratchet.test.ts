/**
 * #1467 / #1466 decision 97 — the hardware ratchet of the signed registry: it engages with a hardware genesis or a
 * `require-hardware` record, and from there `gates.yaml` cannot lower it.
 */
import { describe, expect, it } from "vitest";
import { batchPayloadOf, lineOfBatch, textToSign } from "../../src/trust/batch.js";
import { batchFingerprintOf, LedgerCode, parseLedger } from "../../src/trust/ledger.js";
import { beforeRatchetOf, duplicatedIdsOf } from "../../src/trust/ledger-cutoffs.js";
import { verifyLedger } from "../../src/trust/ledger-verify.js";
import {
  APPROVAL_NAMESPACE,
  cutoffDigestOf,
  genesisHashOf,
  nextRegistryPayload,
  RegistryCode,
  registryPayloadOf,
  SIGNERS_NAMESPACE,
  SignerRole,
  type RegistryRecord,
} from "../../src/trust/registry.js";
import type { Chain } from "../../src/trust/registry-chain.js";
import { hardwareFromOf, levelOf } from "../../src/trust/registry-ratchet.js";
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

describe("where the ratchet engages and the level it asks", () => {
  const chainSince = (hardwareSince: number | undefined): Chain => ({
    records: [],
    genesisHash: hashOf("g"),
    signers: new Map(),
    byFingerprint: new Map(),
    findings: [],
    hardwareSince,
  });

  it("is nowhere for no record, and nowhere for a first key no key reads as", () => {
    expect(hardwareFromOf([])).toBeUndefined();
    const { registry } = softwareStart();
    const first = must(registry.records[0]);
    const unreadable = { ...first, signer: { ...first.signer, publicKey: "not a key line" } };
    expect(hardwareFromOf([unreadable])).toBeUndefined();
  });

  it("is the first require-hardware record, even when that is the first record of all", () => {
    const { registry } = softwareStart();
    const first = must(registry.records[0]);
    const asked: RegistryRecord = { ...first, op: "require-hardware" };
    expect(hardwareFromOf([asked])).toBe(0);
    expect(hardwareFromOf([first, asked])).toBe(1);
    expect(hardwareFromOf([first])).toBeUndefined();
  });

  it("asks hardware of the records from the ratchet on, and what the policy says before it", () => {
    expect(levelOf(chainSince(undefined), 5, "none")).toBe("none");
    expect(levelOf(chainSince(2), 1, "ssh-key")).toBe("ssh-key");
    expect(levelOf(chainSince(2), 2, "ssh-key")).toBe("hardware");
    expect(levelOf(chainSince(2), 3, "none")).toBe("hardware");
    expect(levelOf(chainSince(0), 0, "none")).toBe("hardware");
  });
});

describe("what the ratchet says, in words, and what it carries", () => {
  const messages = (registry: TestRegistry) => check(registry).findings.map((one) => one.message);

  it("a software approver added after a hardware genesis is named by its record", () => {
    const hw = hardwareSigner("alice");
    const registry = new TestRegistry(hw);
    registry.add(hw, softwareSigner("sam"));
    expect(messages(registry)).toEqual([
      `[${RegistryCode.SoftwareApprover}] record 1 adds a software key as approver to a registry that requires hardware keys`,
    ]);
  });

  it("names every software approver that is left, separated by commas", () => {
    const { hw, registry } = softwareStart();
    registry.add(hw, softwareSigner("sam"));
    require(registry, hw, []);
    expect(messages(registry)).toEqual([
      `[${RegistryCode.HardwareRatchet}] record 3 requires hardware while root, sam still holds a software approver key: retire or revoke each first`,
    ]);
  });

  it("asks the touch of every record where the policy is not named: hardware is the default level", () => {
    const { registry } = softwareStart();
    const lax = verifyRegistry(registry.text, { genesisHash: registry.genesisHash }, "ssh-key");
    expect(codes(lax.findings)).toEqual([]);
    const byDefault = verifyRegistry(registry.text, { genesisHash: registry.genesisHash });
    expect(codes(byDefault.findings)).toContain(RegistryCode.NotApprover);
  });

  it("each refusal of require-hardware says which rule it broke", () => {
    const asked = softwareStart();
    require(asked.registry, asked.hw, []);
    expect(messages(asked.registry)).toEqual([
      `[${RegistryCode.HardwareRatchet}] record 2 requires hardware while root still holds a software approver key: retire or revoke each first`,
    ]);

    const noCutoff = softwareStart();
    retire(noCutoff.registry, noCutoff.hw, noCutoff.root);
    require(noCutoff.registry, noCutoff.hw);
    expect(messages(noCutoff.registry)).toEqual([
      `[${RegistryCode.HardwareCutoff}] record 3 requires hardware with no ledgerCutoffDigest`,
    ]);

    const named = softwareStart();
    retire(named.registry, named.hw, named.root);
    named.registry.append(named.hw, {
      op: "require-hardware",
      signer: approver(softwareSigner("someone")),
      ledgerCutoffDigest: cutoffDigestOf([]),
      timestamp: "2026-01-04T00:00:00Z",
    });
    expect(messages(named.registry)).toEqual([
      `[${RegistryCode.HardwareRatchet}] record 3 requires hardware in the name of a key that is not its signer`,
    ]);

    const twice = softwareStart();
    retire(twice.registry, twice.hw, twice.root);
    require(twice.registry, twice.hw, []);
    require(twice.registry, twice.hw, []);
    expect(messages(twice.registry)).toEqual([
      `[${RegistryCode.HardwareRatchet}] record 4 requires hardware in a registry that already does`,
    ]);
  });

  it("a software attester left over does not stop the ratchet: only an active software approver does", () => {
    const { root, hw, registry } = softwareStart();
    registry.add(hw, softwareSigner("ci"), SignerRole.Attester);
    retire(registry, hw, root);
    require(registry, hw, []);
    const result = check(registry);
    expect(result.findings).toEqual([]);
    expect(result.hardwareSince).toBe(4);
  });

  it("a registry that never required hardware names no ratchet at all", () => {
    const result = check(softwareStart().registry);
    expect(result.findings).toEqual([]);
    expect("hardwareSince" in result).toBe(false);
    expect("hardwareCutoffDigest" in result).toBe(false);
  });

  it("a hardware genesis names the ratchet from record 0 and no cutoff, even one its record carries", () => {
    const hw = hardwareSigner("alice");
    const payload = nextRegistryPayload(
      undefined,
      undefined,
      {
        op: "genesis",
        signer: approver(hw),
        ledgerCutoffDigest: cutoffDigestOf(["x"]),
        timestamp: "2026-01-01T00:00:00Z",
      },
      hw.key.fingerprint,
    );
    const record = {
      ...payload,
      signature: hw.sign(registryPayloadOf(payload), SIGNERS_NAMESPACE),
    };
    const result = verifyRegistry(
      `${JSON.stringify(record)}\n`,
      { genesisHash: genesisHashOf(record) },
      "ssh-key",
    );
    expect(result.hardwareSince).toBe(0);
    expect("hardwareCutoffDigest" in result).toBe(false);
  });
});

describe("the ratchet's cutoff over a ledger with lines that do not count", () => {
  /** `root` signed `kept`, then retired and the ratchet engaged over it; the ledger starts with lines that count for nothing. */
  function ratchetedOverLedger() {
    const { root, hw, registry, ledger } = softwareStart();
    const stranger = ledger.sign(softwareSigner("stranger"), [itemOf("case:s/x", hashOf("x"))]);
    const payload = batchPayloadOf(
      registry.genesisHash,
      root.key.fingerprint,
      "2026-02-01T00:00:00Z",
      [itemOf("case:s/f", hashOf("f"))],
      "forged-ids",
    );
    const forgedEntry = { ...must(payload.entries[0]), recordId: "r-forged" };
    const forgedPayload = { ...payload, entries: [forgedEntry] };
    ledger.lines.push(
      lineOfBatch(forgedPayload, root.sign(textToSign(forgedPayload), APPROVAL_NAMESPACE)),
    );
    const kept = ledger.sign(root, [itemOf("case:s/a", hashOf("a"))]);
    retire(registry, hw, root, ledger.fingerprints(kept));
    require(registry, hw, ledger.fingerprints(kept));
    const late = ledger.sign(hw, [itemOf("case:s/b", hashOf("b"))]);
    return { registry, ledger, stranger, kept, late };
  }

  it("a batch no signer holds, or whose record ids are forged, before the named ones does not move the cutoff", () => {
    const { registry, ledger, kept, late } = ratchetedOverLedger();
    const result = verifyLedger(ledger.text, check(registry, "ssh-key"), "ssh-key");
    expect(result.batches.map((one) => one.batchId)).toEqual([kept, late]);
    expect(result.findings.map((one) => one.code).sort()).toEqual(
      [LedgerCode.SignatureLevel, LedgerCode.UnknownSigner].sort(),
    );
  });

  it("a cutoff names no batch of a registry that carries no ratchet", () => {
    const { registry, ledger, kept } = ratchetedOverLedger();
    const verified = check(registry, "ssh-key");
    const batches = parseLedger(ledger.text).batches.filter((one) => one.batchId === kept);
    expect(beforeRatchetOf(batches, verified).size).toBe(1);
    expect(beforeRatchetOf(batches, { ...verified, hardwareSince: undefined }).size).toBe(0);
  });

  it("two lines of one id are named in a finding of their own, with the id", () => {
    const { root, ledger } = softwareStart();
    const first = ledger.sign(root, [itemOf("case:s/a", hashOf("a"))]);
    ledger.sign(root, [itemOf("case:s/b", hashOf("b"))], "2026-02-02T00:00:00Z", first);
    const findings: Parameters<typeof duplicatedIdsOf>[1] = [];
    const duplicated = duplicatedIdsOf(parseLedger(ledger.text).batches, findings);
    expect([...duplicated]).toEqual([first]);
    expect(findings).toStrictEqual([
      {
        code: LedgerCode.Malformed,
        message: `[${LedgerCode.Malformed}] batch ${first}: 2 lines of the ledger hold this id`,
        severity: "error",
        batchId: first,
      },
    ]);
  });
});
