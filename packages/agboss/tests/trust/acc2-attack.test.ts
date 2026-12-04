/** Adversarial acceptance round 2 (#1466/#1467), core side. Each `it` asserts the SECURE behaviour; a failure is a defect. */
import { describe, expect, it } from "vitest";
import { verifyLedger } from "../../src/trust/ledger-verify.js";
import {
  cutoffDigestOf,
  registryRecordHash,
  RegistryCode,
  SignerRole,
} from "../../src/trust/registry.js";
import { registryNotExtendedFindings } from "../../src/trust/registry-pin.js";
import { verifyRegistry } from "../../src/trust/registry-verify.js";
import {
  TestLedger,
  TestRegistry,
  hardwareSigner,
  itemOf,
  softwareSigner,
  type TestSigner,
  must,
} from "./support.js";

const approver = (one: TestSigner) => ({
  id: one.id,
  publicKey: one.line,
  role: SignerRole.Approver,
  kind: "ssh-key" as const,
});
const errors = (f: readonly { severity: string; code: string }[]) =>
  f.filter((x) => x.severity === "error").map((x) => x.code);

describe("A1 registry fork with a retired software key, re-extended to the pinned minimum sequence", () => {
  it("is refused (the ratchet and the retirement cannot be erased by an old software key)", () => {
    const root = softwareSigner("root"); // the agent can read this key file
    const alice = hardwareSigner("alice");
    const honest = new TestRegistry(root);
    honest.add(root, alice); // 1
    honest.append(alice, {
      op: "retire",
      signer: approver(root),
      ledgerCutoffDigest: cutoffDigestOf([]),
      timestamp: "2026-01-03T00:00:00Z",
    }); // 2
    honest.append(alice, {
      op: "require-hardware",
      signer: approver(alice),
      ledgerCutoffDigest: cutoffDigestOf([]),
      timestamp: "2026-01-04T00:00:00Z",
    }); // 3
    const pin = {
      genesisHash: honest.genesisHash,
      minimumSequence: 3,
      minimumHead: registryRecordHash(must(honest.records[3])),
    };
    expect(errors(verifyRegistry(honest.text, pin, "ssh-key").findings)).toEqual([]);
    expect(verifyRegistry(honest.text, pin, "ssh-key").hardwareSince).toBe(3);

    // the fork: same genesis, same record 1, then two records signed by root's software key
    const forked = new TestRegistry(root);
    forked.records.length = 0;
    forked.records.push(...honest.records.slice(0, 2));
    forked.add(root, softwareSigner("m1")); // 2'
    forked.add(root, softwareSigner("m2")); // 3'
    const result = verifyRegistry(forked.text, pin, "ssh-key");
    // the agent now signs approvals with root at ssh-key
    const ledger = new TestLedger(forked);
    ledger.sign(root, [itemOf("case:s/a", "a".repeat(64))]);
    const accepted = verifyLedger(ledger.text, result, "ssh-key").batches.length;
    expect({
      errors: errors(result.findings),
      hardwareSince: result.hardwareSince,
      accepted,
    }).not.toEqual({
      errors: [],
      hardwareSince: undefined,
      accepted: 1,
    });
  });
});

describe("A2 ratchet cutoff vs a junk batch of a retired key interleaved before the ratchet", () => {
  it("keeps the honest software-era approvals (the CLI digest and the verifier agree)", () => {
    const root = softwareSigner("root");
    const alice = hardwareSigner("alice");
    const reg = new TestRegistry(root);
    reg.add(root, alice);
    const ledger = new TestLedger(reg);
    const l1 = ledger.sign(root, [itemOf("case:s/a", "a".repeat(64))]);
    reg.append(alice, {
      op: "retire",
      signer: approver(root),
      ledgerCutoffDigest: cutoffDigestOf(ledger.fingerprints(l1)),
      timestamp: "2026-01-03T00:00:00Z",
    });
    // the agent appends a batch with the retired root key (refused by the cutoff) ...
    const junk = ledger.sign(root, [itemOf("case:s/x", "x".repeat(64))]);
    const l2 = ledger.sign(alice, [itemOf("case:s/b", "b".repeat(64))]);
    // ... and the human's `signers require-hardware` digests `ledger.batches` (cutoff-refused ones excluded)
    const atRatchet = verifyLedger(
      ledger.text,
      verifyRegistry(reg.text, { genesisHash: reg.genesisHash }, "ssh-key"),
      "ssh-key",
    );
    expect(atRatchet.batches.map((b) => b.batchId)).toEqual([l1, l2]);
    reg.append(alice, {
      op: "require-hardware",
      signer: approver(alice),
      ledgerCutoffDigest: cutoffDigestOf(ledger.fingerprints(l1, l2)),
      timestamp: "2026-01-04T00:00:00Z",
    });
    const after = verifyLedger(
      ledger.text,
      verifyRegistry(reg.text, { genesisHash: reg.genesisHash }, "ssh-key"),
      "ssh-key",
    );
    expect(after.batches.map((b) => b.batchId)).toContain(l1);
    expect(junk).toBeDefined();
  });
});

describe("A1 the base branch's registry is a prefix of the branch's", () => {
  const lines = ['{"a":1}', '{"b":2}', '{"c":3}'];
  it("accepts an extension, equal text and surrounding blank lines; names the first record that is missing or changed", () => {
    const base = lines.slice(0, 2).join("\n");
    expect(registryNotExtendedFindings(base, `${lines.join("\n")}\n`)).toEqual([]);
    expect(registryNotExtendedFindings(`${base}\n\n`, base)).toEqual([]);
    expect(
      registryNotExtendedFindings(base, lines.slice(0, 1).join("\n")).map((f) => f.seq),
    ).toEqual([1]);
    expect(
      registryNotExtendedFindings(base, [lines[0], '{"x":9}', lines[2]].join("\n")).map(
        (f) => f.seq,
      ),
    ).toEqual([1]);
    // line ends and the blanks around a line are no part of it
    expect(registryNotExtendedFindings(lines.slice(0, 2).join("\r\n"), lines.join("\n"))).toEqual(
      [],
    );
    expect(registryNotExtendedFindings(`  ${must(lines[0])} \t`, lines.join("\n"))).toEqual([]);
    expect(registryNotExtendedFindings(base, lines.slice(0, 1).join("\n"))).toStrictEqual([
      {
        code: RegistryCode.NotAppended,
        message: `[${RegistryCode.NotAppended}] the registry of the base branch is not a prefix of this branch's: its record 1 is missing or changed, a branch only appends`,
        severity: "error",
        seq: 1,
      },
    ]);
    // the same lines in another order are not a prefix
    expect(
      registryNotExtendedFindings(base, [lines[1], lines[0]].join("\n")).map((f) => f.code),
    ).toEqual([RegistryCode.NotAppended]);
  });
});
