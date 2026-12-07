/**
 * #1467 — the signers' registry: what the chain says of itself, record by record. Each fault is one signed record
 * made to carry exactly one defect, and the findings are asserted whole (code, message, sequence, severity): a
 * finding that names the wrong record or carries no words is as wrong as no finding.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Chain } from "../../src/trust/registry-chain.js";
import { checkPin, checkpointOf } from "../../src/trust/registry-pin.js";
import {
  APPROVAL_NAMESPACE,
  RegistryCode,
  SIGNERS_NAMESPACE,
  SignerRole,
  cutoffDigestOf,
  genesisHashOf,
  nextRegistryPayload,
  parseRegistry,
  registryFinding,
  registryPayloadOf,
  registryRecordHash,
  type RegistryPayload,
  type RegistryRecord,
  type RegistrySigner,
} from "../../src/trust/registry.js";
import { verifyRegistry } from "../../src/trust/registry-verify.js";
import { TestRegistry, hardwareSigner, must, softwareSigner, type TestSigner } from "./support.js";

const signerOf = (one: TestSigner, role: SignerRole = SignerRole.Approver): RegistrySigner => ({
  id: one.id,
  publicKey: one.line,
  role,
  kind: "ssh-key",
});

/** A record signed by `by` over exactly the payload given: the payload may be any defect. */
const signed = (by: TestSigner, payload: RegistryPayload): RegistryRecord => ({
  ...payload,
  signature: by.sign(registryPayloadOf(payload), SIGNERS_NAMESPACE),
});

const textOf = (records: readonly RegistryRecord[]): string =>
  `${records.map((one) => JSON.stringify(one)).join("\n")}\n`;

/** The payload the next record of `records` should carry, with `over` laid on top. */
function payloadAfter(
  records: readonly RegistryRecord[],
  by: TestSigner,
  next: { op: RegistryPayload["op"]; signer: RegistrySigner; [key: string]: unknown },
  over: Partial<RegistryPayload> = {},
): RegistryPayload {
  const first = records[0];
  return {
    ...nextRegistryPayload(
      records.at(-1),
      first === undefined ? undefined : genesisHashOf(first),
      { timestamp: "2026-01-02T00:00:00Z", ...next },
      by.key.fingerprint,
    ),
    ...over,
  };
}

const genesisOf = (
  by: TestSigner,
  role = SignerRole.Approver,
  over: Partial<RegistryPayload> = {},
) =>
  signed(
    by,
    payloadAfter(
      [],
      by,
      { op: "genesis", signer: signerOf(by, role), timestamp: "2026-01-01T00:00:00Z" },
      over,
    ),
  );

const verified = (
  records: readonly RegistryRecord[],
  mode: "hardware" | "ssh-key" | "none" = "hardware",
) => verifyRegistry(textOf(records), { genesisHash: genesisHashOf(must(records[0])) }, mode);

describe("the constants and the small functions of the registry", () => {
  it("the namespaces are the ones of the spec", () => {
    expect(SIGNERS_NAMESPACE).toBe("agboss.signers.v1");
    expect(APPROVAL_NAMESPACE).toBe("agboss.approval.v1");
  });

  it("a record's hash is the SHA-256 of its canonical line, signature included", () => {
    const alice = hardwareSigner("alice");
    const record = genesisOf(alice);
    const sorted = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(sorted)
        : value !== null && typeof value === "object"
          ? Object.fromEntries(
              Object.entries(value)
                .sort(([a], [b]) => (a < b ? -1 : 1))
                .map(([key, one]) => [key, sorted(one)]),
            )
          : value;
    const text = JSON.stringify(sorted(record));
    expect(registryRecordHash(record)).toBe(createHash("sha256").update(text).digest("hex"));
    expect(registryRecordHash({ ...record, signature: "x" })).not.toBe(registryRecordHash(record));
  });

  it("the genesis hash covers the payload and not the signature; the cutoff digest covers the ids sorted", () => {
    const alice = hardwareSigner("alice");
    const record = genesisOf(alice);
    expect(genesisHashOf({ ...record, signature: "other" })).toBe(genesisHashOf(record));
    const ids = ["b-2", "b-1"];
    expect(cutoffDigestOf(ids)).toBe(createHash("sha256").update('["b-1","b-2"]').digest("hex"));
    expect(ids).toEqual(["b-2", "b-1"]);
  });

  it("a finding carries its code in its words, its severity, and a sequence only where there is one", () => {
    expect(registryFinding(RegistryCode.Chain, "words", 0)).toStrictEqual({
      code: RegistryCode.Chain,
      message: "[signers.chain-broken] words",
      severity: "error",
      seq: 0,
    });
    expect(registryFinding(RegistryCode.Unpinned, "words", undefined, "warning")).toStrictEqual({
      code: RegistryCode.Unpinned,
      message: "[signers.root-unpinned] words",
      severity: "warning",
    });
  });

  it("the next record of an empty chain is the first: sequence 0, no predecessor, no registry yet", () => {
    const alice = hardwareSigner("alice");
    const next = { op: "genesis", signer: signerOf(alice), timestamp: "t" } as const;
    expect(nextRegistryPayload(undefined, "ignored", next, "fp")).toStrictEqual({
      seq: 0,
      previous: null,
      registryGenesisHash: null,
      ...next,
      signedBy: "fp",
    });
  });

  it("the next record of a chain follows the last and names the registry, or null when none is known", () => {
    const alice = hardwareSigner("alice");
    const last = genesisOf(alice);
    const next = { op: "add", signer: signerOf(alice), timestamp: "t" } as const;
    expect(nextRegistryPayload(last, "root", next, "fp")).toMatchObject({
      seq: 1,
      previous: registryRecordHash(last),
      registryGenesisHash: "root",
    });
    expect(nextRegistryPayload(last, undefined, next, "fp").registryGenesisHash).toBeNull();
  });
});

describe("parseRegistry", () => {
  const alice = hardwareSigner("alice");
  const good = genesisOf(alice);

  it("reads the records, skipping blank lines", () => {
    const parsed = parseRegistry(`\n${JSON.stringify(good)}\n  \n`);
    expect(parsed.records).toEqual([good]);
    expect(parsed.findings).toEqual([]);
  });

  it("reports each line that is not a record of the shape, by its number, and reads on", () => {
    const text = [
      JSON.stringify(good),
      "not json",
      "null",
      "[]",
      JSON.stringify({ ...good, seq: "0" }),
      JSON.stringify({ ...good, signature: undefined }),
      JSON.stringify({ ...good, signer: undefined }),
      JSON.stringify({ ...good, signer: { id: "x" } }),
      JSON.stringify({ ...good, seq: 1 }),
    ].join("\n");
    const parsed = parseRegistry(text);
    expect(parsed.records.map((one) => one.seq)).toEqual([0, 1]);
    expect(parsed.findings).toStrictEqual(
      [2, 3, 4, 5, 6, 7, 8].map((line) => ({
        code: RegistryCode.Malformed,
        message: `[signers.record-malformed] line ${String(line)} of signers.jsonl is not a registry record`,
        severity: "error",
        seq: line - 1,
      })),
    );
  });
});

describe("an empty registry", () => {
  it("says so, with nothing in it", () => {
    for (const text of ["", "\n \n"]) {
      const result = verifyRegistry(text, { genesisHash: "x" });
      expect(result.records).toEqual([]);
      expect(result.genesisHash).toBeUndefined();
      expect(result.signers.size).toBe(0);
      expect(result.findings).toStrictEqual([
        {
          code: RegistryCode.Empty,
          message: "[signers.registry-empty] signers.jsonl holds no record",
          severity: "error",
        },
      ]);
    }
  });

  it("keeps the lines it could not read in front of the empty finding", () => {
    const result = verifyRegistry("junk\n");
    expect(result.findings.map((one) => one.code)).toEqual([
      RegistryCode.Malformed,
      RegistryCode.Empty,
    ]);
    expect(result.signers.size).toBe(0);
  });

  it("a chain with unreadable lines keeps them in its findings, ahead of what the walk finds", () => {
    const alice = hardwareSigner("alice");
    const result = verifyRegistry(`junk\n${textOf([genesisOf(alice)])}`);
    expect(result.findings.map((one) => one.code)).toEqual([
      RegistryCode.Malformed,
      RegistryCode.Unpinned,
    ]);
    expect(result.records).toHaveLength(1);
  });
});

describe("the links of a chain", () => {
  const alice = hardwareSigner("alice");
  const bob = hardwareSigner("bob");
  const genesis = genesisOf(alice);
  const addBob = (over: Partial<RegistryPayload> = {}) =>
    signed(alice, payloadAfter([genesis], alice, { op: "add", signer: signerOf(bob) }, over));

  it("a good chain has no finding and holds both signers", () => {
    const result = verified([genesis, addBob()]);
    expect(result.findings).toEqual([]);
    expect([...result.signers.keys()]).toEqual(["alice", "bob"]);
    expect(result.signers.get("bob")).toMatchObject({
      role: "approver",
      status: "active",
      addedBy: alice.key.fingerprint,
    });
    expect(result.genesisHash).toBe(genesisHashOf(genesis));
  });

  it("a wrong sequence number is named with the number it has", () => {
    expect(verified([genesis, addBob({ seq: 5 })]).findings).toStrictEqual([
      {
        code: RegistryCode.Sequence,
        message: "[signers.sequence-broken] record 1 has sequence 5",
        severity: "error",
        seq: 1,
      },
    ]);
  });

  it("a record not chained to the one before it is named; a first record with a predecessor too", () => {
    expect(verified([genesis, addBob({ previous: "0".repeat(64) })]).findings).toStrictEqual([
      {
        code: RegistryCode.Chain,
        message: "[signers.chain-broken] record 1 is not chained to the record before it",
        severity: "error",
        seq: 1,
      },
    ]);
    expect(
      verified([genesisOf(alice, SignerRole.Approver, { previous: "0".repeat(64) })]).findings,
    ).toStrictEqual([
      {
        code: RegistryCode.Chain,
        message: "[signers.chain-broken] record 0 is not chained to the record before it",
        severity: "error",
        seq: 0,
      },
    ]);
  });

  it("a record bound to another registry is named, and so is a first record bound to one", () => {
    expect(
      verified([genesis, addBob({ registryGenesisHash: "f".repeat(64) })]).findings,
    ).toStrictEqual([
      {
        code: RegistryCode.Chain,
        message: "[signers.chain-broken] record 1 is bound to another registry",
        severity: "error",
        seq: 1,
      },
    ]);
    expect(
      verifyRegistry(
        textOf([genesisOf(alice, SignerRole.Approver, { registryGenesisHash: "f".repeat(64) })]),
      ).findings.map((one) => one.message),
    ).toContain("[signers.chain-broken] record 0 is bound to another registry");
  });

  it("`genesis` is the first record and only it", () => {
    const wrongFirst = signed(
      alice,
      payloadAfter([], alice, {
        op: "add",
        signer: signerOf(alice),
        timestamp: "2026-01-01T00:00:00Z",
      }),
    );
    expect(verified([wrongFirst]).findings).toStrictEqual([
      {
        code: RegistryCode.Malformed,
        message: '[signers.record-malformed] record 0: "genesis" is the first record and only it',
        severity: "error",
        seq: 0,
      },
    ]);
    const second = signed(
      alice,
      payloadAfter([genesis], alice, { op: "genesis", signer: signerOf(bob) }),
    );
    expect(verified([genesis, second]).findings).toStrictEqual([
      {
        code: RegistryCode.Malformed,
        message: '[signers.record-malformed] record 1: "genesis" is the first record and only it',
        severity: "error",
        seq: 1,
      },
    ]);
  });

  it("a record that failed changes nobody's standing: the signer it tried to add is not held", () => {
    const result = verified([genesis, addBob({ seq: 5 })]);
    expect([...result.signers.keys()]).toEqual(["alice"]);
  });

  it("a record's fault does not hide the next one's: both are reported, in order", () => {
    const result = verified([
      genesis,
      addBob({ seq: 7 }),
      signed(
        alice,
        payloadAfter(
          [genesis],
          alice,
          { op: "add", signer: signerOf(softwareSigner("sam"), SignerRole.Attester) },
          { seq: 8 },
        ),
      ),
    ]);
    expect(result.findings.map((one) => one.seq)).toEqual([1, 2, 2]);
  });
});

describe("who may sign a record", () => {
  const alice = hardwareSigner("alice");
  const bob = hardwareSigner("bob");
  const genesis = genesisOf(alice);

  it("the first record names an approver", () => {
    const custodian = genesisOf(alice, SignerRole.Custodian);
    expect(verified([custodian]).findings).toStrictEqual([
      {
        code: RegistryCode.NotApprover,
        message: "[signers.signed-by-no-approver] the first record names an approver",
        severity: "error",
        seq: 0,
      },
    ]);
  });

  it("a key the registry does not hold cannot sign a record", () => {
    const stranger = hardwareSigner("mallory");
    const record = signed(
      stranger,
      payloadAfter([genesis], stranger, { op: "add", signer: signerOf(bob) }),
    );
    expect(verified([genesis, record]).findings).toStrictEqual([
      {
        code: RegistryCode.NotApprover,
        message:
          "[signers.signed-by-no-approver] record 1 is signed by a key no registered approver holds",
        severity: "error",
        seq: 1,
      },
    ]);
  });

  it("a signer that is no approver cannot sign a record, and nor can one that was retired", () => {
    const registry = new TestRegistry(alice);
    registry.add(alice, bob, SignerRole.Custodian);
    const fromCustodian = signed(
      bob,
      payloadAfter(registry.records, bob, { op: "add", signer: signerOf(hardwareSigner("carol")) }),
    );
    expect(verified([...registry.records, fromCustodian]).findings).toStrictEqual([
      {
        code: RegistryCode.NotApprover,
        message:
          "[signers.signed-by-no-approver] record 2 is signed by a key that is not an active approver",
        severity: "error",
        seq: 2,
      },
    ]);

    const second = new TestRegistry(alice);
    second.add(alice, bob);
    second.append(alice, {
      op: "retire",
      signer: signerOf(bob),
      ledgerCutoffDigest: cutoffDigestOf([]),
      timestamp: "2026-01-03T00:00:00Z",
    });
    const fromRetired = signed(
      bob,
      payloadAfter(second.records, bob, { op: "add", signer: signerOf(hardwareSigner("carol")) }),
    );
    expect(verified([...second.records, fromRetired]).findings.map((one) => one.message)).toEqual([
      "[signers.signed-by-no-approver] record 3 is signed by a key that is not an active approver",
    ]);
  });

  it("a hardware policy refuses a software key on a record, the other levels accept it", () => {
    const sam = softwareSigner("sam");
    const first = genesisOf(sam);
    expect(verified([first]).findings).toStrictEqual([
      {
        code: RegistryCode.NotApprover,
        message:
          "[signers.signed-by-no-approver] record 0: the policy requires a hardware key, and its signer's is a software key",
        severity: "error",
        seq: 0,
      },
    ]);
    expect(verified([first], "ssh-key").findings).toEqual([]);
    expect(verified([first], "none").findings).toEqual([]);
  });

  it("a hardware genesis engages the ratchet: its touch is asked of it at every level", () => {
    const lazy = hardwareSigner("lazy", 0x00);
    const first = genesisOf(lazy);
    for (const mode of ["ssh-key", "none", "hardware"] as const)
      expect(verified([first], mode).findings.map((one) => one.message)).toEqual([
        "[signers.signature-invalid] record 0: the signature does not verify (user-presence)",
      ]);
  });

  it("a hardware key that was not touched is accepted below the hardware level, in a registry with a software root", () => {
    const root = softwareSigner("root");
    const lazy = hardwareSigner("lazy", 0x00);
    const first = genesisOf(root);
    const add = signed(
      root,
      payloadAfter([first], root, {
        op: "add",
        signer: signerOf(lazy),
        timestamp: "2026-01-02T00:00:00Z",
      }),
    );
    const next = signed(
      lazy,
      payloadAfter([first, add], lazy, {
        op: "add",
        signer: signerOf(softwareSigner("ci"), SignerRole.Attester),
        timestamp: "2026-01-03T00:00:00Z",
      }),
    );
    expect(verified([first, add, next], "ssh-key").findings).toEqual([]);
    expect(verified([first, add, next], "none").findings).toEqual([]);
  });
});

describe("the signature of a record", () => {
  const alice = hardwareSigner("alice");
  const bob = hardwareSigner("bob");
  const registry = new TestRegistry(alice);
  registry.add(alice, bob);
  const genesis = must(registry.records[0]);

  it("a record signed by another approver than the one it names is refused: the signature is another key's", () => {
    const payload = payloadAfter(registry.records, alice, {
      op: "add",
      signer: signerOf(hardwareSigner("carol")),
    });
    const forged = {
      ...payload,
      signature: bob.sign(registryPayloadOf(payload), SIGNERS_NAMESPACE),
    };
    expect(forged.signedBy).toBe(alice.key.fingerprint);
    const result = verifyRegistry(textOf([...registry.records, forged]), {
      genesisHash: genesisHashOf(genesis),
    });
    expect(result.findings).toStrictEqual([
      {
        code: RegistryCode.Signature,
        message:
          "[signers.signature-invalid] record 2: the signature does not verify (another key)",
        severity: "error",
        seq: 2,
      },
    ]);
  });

  it("a first record that says another fingerprint signed it is refused though the key signed it", () => {
    const record = genesisOf(alice, SignerRole.Approver, { signedBy: "SHA256:someone-else" });
    expect(verified([record]).findings).toStrictEqual([
      {
        code: RegistryCode.Signature,
        message:
          "[signers.signature-invalid] record 0: the signature does not verify (another key)",
        severity: "error",
        seq: 0,
      },
    ]);
  });

  it("a signature that is no signature is named by the word of the failure", () => {
    const record = { ...genesisOf(alice), signature: "not a signature" };
    expect(verified([record]).findings.map((one) => one.message)).toEqual([
      "[signers.signature-invalid] record 0: the signature does not verify (malformed)",
    ]);
    const other = {
      ...genesisOf(alice),
      signature: alice.sign(registryPayloadOf(genesisOf(alice)), APPROVAL_NAMESPACE),
    };
    expect(verified([other]).findings.map((one) => one.message)).toEqual([
      "[signers.signature-invalid] record 0: the signature does not verify (namespace)",
    ]);
  });

  it("an edited record fails its signature", () => {
    const record = { ...genesisOf(alice), timestamp: "2030-01-01T00:00:00Z" };
    expect(verified([record]).findings.map((one) => one.message)).toEqual([
      "[signers.signature-invalid] record 0: the signature does not verify (signature)",
    ]);
  });

  it("a key this verifier does not accept is named, and the record does nothing else", () => {
    const bad = signed(
      alice,
      payloadAfter([genesis], alice, {
        op: "add",
        signer: {
          id: "odd",
          publicKey: "ssh-rsa AAAA nope",
          role: SignerRole.Approver,
          kind: "ssh-key",
        },
      }),
    );
    const result = verified([genesis, bad]);
    expect(result.findings).toStrictEqual([
      {
        code: RegistryCode.Malformed,
        message: "[signers.record-malformed] record 1 names a key this verifier does not accept",
        severity: "error",
        seq: 1,
      },
    ]);
    expect([...result.signers.keys()]).toEqual(["alice"]);
  });
});

describe("adding a signer", () => {
  const alice = hardwareSigner("alice");
  const bob = hardwareSigner("bob");
  const genesis = genesisOf(alice);

  const duplicateFinding = (seq: number) => ({
    code: RegistryCode.Duplicate,
    message: `[signers.duplicate-signer] record ${String(seq)} adds a signer or a key the registry already holds`,
    severity: "error",
    seq,
  });

  it("a signer id already held is refused, and the first holder stays as it was", () => {
    const again = signed(
      alice,
      payloadAfter([genesis], alice, { op: "add", signer: { ...signerOf(bob), id: "alice" } }),
    );
    const result = verified([genesis, again]);
    expect(result.findings).toStrictEqual([duplicateFinding(1)]);
    expect(result.signers.get("alice")?.key.fingerprint).toBe(alice.key.fingerprint);
    expect(result.signers.size).toBe(1);
  });

  it("a key already held under another id is refused, and the id is not taken", () => {
    const again = signed(
      alice,
      payloadAfter([genesis], alice, { op: "add", signer: { ...signerOf(alice), id: "alias" } }),
    );
    const result = verified([genesis, again]);
    expect(result.findings).toStrictEqual([duplicateFinding(1)]);
    expect([...result.signers.keys()]).toEqual(["alice"]);
  });

  it("a signer added under the roles of the spec keeps its role", () => {
    const registry = new TestRegistry(alice);
    registry.add(alice, bob, SignerRole.Attester);
    expect(verified(registry.records).signers.get("bob")?.role).toBe(SignerRole.Attester);
  });
});

describe("a signer who leaves", () => {
  const alice = hardwareSigner("alice");
  const bob = hardwareSigner("bob");
  const carol = hardwareSigner("carol");
  const dave = hardwareSigner("dave");
  const base = (): TestRegistry => {
    const registry = new TestRegistry(alice);
    registry.add(alice, bob);
    return registry;
  };

  it("retiring a signer the registry does not hold, or whose key is another, is refused", () => {
    const registry = base();
    registry.append(alice, {
      op: "retire",
      signer: signerOf(carol),
      ledgerCutoffDigest: "d",
      timestamp: "t",
    });
    registry.append(alice, {
      op: "revoke",
      signer: { ...signerOf(carol), id: "bob" },
      timestamp: "t",
    });
    expect(verified(registry.records).findings).toStrictEqual([
      {
        code: RegistryCode.UnknownSigner,
        message: "[signers.unknown-signer] record 2 retires a signer the registry does not hold",
        severity: "error",
        seq: 2,
      },
      {
        code: RegistryCode.UnknownSigner,
        message: "[signers.unknown-signer] record 3 revokes a signer the registry does not hold",
        severity: "error",
        seq: 3,
      },
    ]);
  });

  it("retire with a cutoff keeps the cutoff on the signer and marks it retired", () => {
    const registry = base();
    registry.append(alice, {
      op: "retire",
      signer: signerOf(bob),
      ledgerCutoffDigest: "cut",
      timestamp: "t",
    });
    const result = verified(registry.records);
    expect(result.findings).toEqual([]);
    expect(result.signers.get("bob")).toMatchObject({
      status: "retired",
      ledgerCutoffDigest: "cut",
    });
    expect(result.signers.get("bob")).not.toHaveProperty("revokedAt");
  });

  it("retire with no cutoff is refused with its words, and the signer is retired with no cutoff on it", () => {
    const registry = base();
    registry.append(alice, { op: "retire", signer: signerOf(bob), timestamp: "t" });
    const result = verified(registry.records);
    expect(result.findings).toStrictEqual([
      {
        code: RegistryCode.Cutoff,
        message:
          "[signers.retire-cutoff-missing] record 2 retires a signer with no ledgerCutoffDigest",
        severity: "error",
        seq: 2,
      },
    ]);
    expect(Object.keys(must(result.signers.get("bob"))).sort()).toEqual([
      "addedBy",
      "id",
      "key",
      "role",
      "status",
    ]);
    expect(result.signers.get("bob")?.status).toBe("retired");
  });

  it("revoke marks the key revoked at the time of the record and says nothing when it added nobody", () => {
    const registry = base();
    registry.append(alice, {
      op: "revoke",
      signer: signerOf(bob),
      timestamp: "2026-03-01T00:00:00Z",
    });
    const result = verified(registry.records);
    expect(result.findings).toEqual([]);
    expect(result.signers.get("bob")).toMatchObject({
      status: "revoked",
      revokedAt: "2026-03-01T00:00:00Z",
    });
  });

  /** alice added bob, carol and dave; bob added eve. */
  const crowd = (): { registry: TestRegistry; eve: TestSigner } => {
    const eve = hardwareSigner("eve");
    const registry = base();
    registry.add(alice, carol);
    registry.add(alice, dave);
    registry.add(bob, eve);
    return { registry, eve };
  };

  it("a revoke names every signer the key added that it neither revokes nor keeps, and only those", () => {
    const { registry } = crowd();
    registry.append(bob, {
      op: "revoke",
      signer: signerOf(alice),
      coRevoke: ["carol"],
      reaffirm: ["bob"],
      timestamp: "2026-03-01T00:00:00Z",
    });
    expect(verified(registry.records).findings).toStrictEqual([
      {
        code: RegistryCode.CoRevoke,
        message:
          "[signers.revoke-incomplete] record 5 revokes a key that added dave: co-revoke or reaffirm each",
        severity: "error",
        seq: 5,
      },
    ]);
  });

  it("several unattended signers are all named, in the registry's order", () => {
    const { registry } = crowd();
    registry.append(bob, {
      op: "revoke",
      signer: signerOf(alice),
      timestamp: "2026-03-01T00:00:00Z",
    });
    expect(verified(registry.records).findings.map((one) => one.message)).toEqual([
      "[signers.revoke-incomplete] record 5 revokes a key that added bob, carol, dave: co-revoke or reaffirm each",
    ]);
  });

  it("coRevoke and reaffirm each settle their signers: neither list alone settles the other's", () => {
    const { registry } = crowd();
    registry.append(bob, {
      op: "revoke",
      signer: signerOf(alice),
      coRevoke: ["carol", "dave"],
      reaffirm: ["bob"],
      timestamp: "2026-03-01T00:00:00Z",
    });
    const result = verified(registry.records);
    expect(result.findings).toEqual([]);
    expect(result.signers.get("carol")).toMatchObject({
      status: "revoked",
      revokedAt: "2026-03-01T00:00:00Z",
    });
    expect(result.signers.get("dave")).toMatchObject({
      status: "revoked",
      revokedAt: "2026-03-01T00:00:00Z",
    });
    expect(result.signers.get("bob")?.status).toBe("active");
    expect(result.signers.get("alice")?.status).toBe("revoked");
    expect(result.signers.get("eve")?.status).toBe("active");
  });

  it("a signer already revoked is not asked about again", () => {
    const { registry } = crowd();
    registry.append(bob, {
      op: "revoke",
      signer: signerOf(carol),
      timestamp: "2026-02-01T00:00:00Z",
    });
    registry.append(bob, {
      op: "revoke",
      signer: signerOf(alice),
      coRevoke: ["dave"],
      reaffirm: ["bob"],
      timestamp: "2026-03-01T00:00:00Z",
    });
    expect(verified(registry.records).findings).toEqual([]);
  });

  it("a co-revoke naming a signer nobody holds changes nobody and invents nobody", () => {
    const registry = base();
    registry.append(bob, {
      op: "revoke",
      signer: signerOf(alice),
      coRevoke: ["ghost"],
      reaffirm: ["bob"],
      timestamp: "2026-03-01T00:00:00Z",
    });
    const result = verified(registry.records);
    expect(result.findings).toEqual([]);
    expect(result.signers.has("ghost")).toBe(false);
  });
});

describe("the checkpoint (decision 111)", () => {
  const hash = "ab".repeat(32);
  it("is <seq>:<recordHash>: the sequence and the hash of its record, together", () => {
    expect(checkpointOf(`0:${hash}`)).toStrictEqual({ minimumSequence: 0, minimumHead: hash });
    expect(checkpointOf(`123456789012345:${hash}`)).toStrictEqual({
      minimumSequence: 123456789012345,
      minimumHead: hash,
    });
  });

  it.each([
    "",
    "5",
    "5:",
    `:${hash}`,
    `5x:${hash}`,
    `-1:${hash}`,
    `1.5:${hash}`,
    `1234567890123456:${hash}`,
    `5:${"AB".repeat(32)}`,
    `5:${"ab".repeat(31)}`,
    `5:${hash}0`,
    ` 5:${hash}`,
    `5:${hash}\n6:${hash}`,
    hash,
  ])("%j is no checkpoint: NaN and a head no record has, so the registry fails closed", (text) => {
    expect(checkpointOf(text)).toStrictEqual({
      minimumSequence: Number.NaN,
      minimumHead: "malformed",
    });
  });
});

describe("the pin", () => {
  const alice = hardwareSigner("alice");
  const registry = new TestRegistry(alice);
  registry.add(alice, hardwareSigner("bob"));
  registry.add(alice, hardwareSigner("carol"));
  const root = registry.genesisHash;
  const rollbackOf = (minimumSequence: number | undefined) =>
    verifyRegistry(registry.text, {
      genesisHash: root,
      ...(minimumSequence === undefined ? {} : { minimumSequence }),
    }).findings;

  it("a root that is not the pinned one is named with both", () => {
    const result = verifyRegistry(registry.text, { genesisHash: "a".repeat(64) });
    expect(result.findings).toStrictEqual([
      {
        code: RegistryCode.RootMismatch,
        message: `[signers.root-mismatch] the registry's first record (${root}) is not the pinned root (${"a".repeat(64)})`,
        severity: "error",
        seq: 0,
      },
    ]);
  });

  it("no pin is a warning, and an error when the run requires one", () => {
    expect(verifyRegistry(registry.text).findings).toStrictEqual([
      {
        code: RegistryCode.Unpinned,
        message:
          "[signers.root-unpinned] the registry's first record is pinned nowhere (AGBOSS_SIGNERS_ROOT): a registry rewritten whole cannot be told from the original",
        severity: "warning",
      },
    ]);
    expect(
      verifyRegistry(registry.text, { requirePin: false }).findings.map((one) => one.severity),
    ).toEqual(["warning"]);
    expect(verifyRegistry(registry.text, { requirePin: true }).findings).toStrictEqual([
      {
        code: RegistryCode.Unpinned,
        message:
          "[signers.root-unpinned] the registry's first record is pinned nowhere (AGBOSS_SIGNERS_ROOT) and this run requires a pin (CI): no approval counts",
        severity: "error",
      },
    ]);
  });

  it("a requirement of a pin is met by the root, the minimum sequence and its head, and by nothing less", () => {
    const head = registryRecordHash(must(registry.records[0]));
    const full = { genesisHash: root, minimumSequence: 0, minimumHead: head, requirePin: true };
    expect(verifyRegistry(registry.text, full).findings).toEqual([]);
    const codes = (pin: object) =>
      verifyRegistry(registry.text, pin).findings.map((one) => one.code);
    expect(codes({ genesisHash: root, requirePin: true })).toEqual([RegistryCode.Rollback]);
    const { minimumHead: _head, ...noHead } = full;
    expect(codes(noHead)).toEqual([RegistryCode.Rollback]);
    expect(codes({ ...full, minimumHead: "0".repeat(64) })).toEqual([RegistryCode.Rollback]);
    // a head with no sequence cannot be checked
    expect(codes({ genesisHash: root, minimumHead: head })).toEqual([RegistryCode.Rollback]);
    // outside a run that requires the pin, the sequence alone is enough
    expect(codes({ genesisHash: root, minimumSequence: 0 })).toEqual([]);
  });

  it("each refusal of the pin says what is missing, in these words", () => {
    const head = registryRecordHash(must(registry.records[0]));
    const only = (pin: object) =>
      verifyRegistry(registry.text, { genesisHash: root, ...pin }).findings;
    const rollback = (message: string, seq?: number) => ({
      code: RegistryCode.Rollback,
      message: `[signers.rollback] ${message}`,
      severity: "error",
      ...(seq === undefined ? {} : { seq }),
    });
    expect(only({ minimumHead: head })).toStrictEqual([
      rollback(
        "a pinned head names no minimum sequence: the rollback check cannot run, so no approval counts",
      ),
    ]);
    expect(only({ requirePin: true })).toStrictEqual([
      rollback(
        "the root is pinned without a checkpoint (AGBOSS_SIGNERS_CHECKPOINT=<seq>:<recordHash>) and this run requires one: a rolled-back registry cannot be told, so no approval counts",
      ),
    ]);
    expect(only({ minimumSequence: 0, requirePin: true })).toStrictEqual([
      rollback(
        "the minimum sequence is pinned without the hash of its record and this run requires one: a forked registry cannot be told, so no approval counts",
      ),
    ]);
    expect(only({ minimumSequence: 1, minimumHead: "0".repeat(64) })).toStrictEqual([
      rollback(
        "the record at the pinned sequence 1 is not the pinned head (AGBOSS_SIGNERS_CHECKPOINT): the registry is a fork of the pinned one",
        1,
      ),
    ]);
  });

  it("a chain that has no record at the pinned sequence has no head to match", () => {
    const chain: Chain = {
      records: [{ ...must(registry.records[0]), seq: 5 }],
      genesisHash: root,
      signers: new Map(),
      byFingerprint: new Map(),
      findings: [],
      hardwareSince: undefined,
    };
    checkPin(chain, { genesisHash: root, minimumSequence: 3, minimumHead: "a".repeat(64) });
    // not even the hash of a record that is not there makes it the pinned one
    const emptyHash = registryRecordHash(undefined as never);
    const again: Chain = { ...chain, findings: [] };
    checkPin(again, { genesisHash: root, minimumSequence: 3, minimumHead: emptyHash });
    expect(again.findings).toStrictEqual(chain.findings);
    expect(chain.findings).toStrictEqual([
      {
        code: RegistryCode.Rollback,
        message:
          "[signers.rollback] the record at the pinned sequence 3 is not the pinned head (AGBOSS_SIGNERS_CHECKPOINT): the registry is a fork of the pinned one",
        severity: "error",
        seq: 3,
      },
    ]);
  });

  it("a registry that reaches the minimum, or goes past it, is not rolled back; below it, it is, and says where it ends", () => {
    expect(rollbackOf(undefined)).toEqual([]);
    expect(rollbackOf(0)).toEqual([]);
    expect(rollbackOf(1)).toEqual([]);
    expect(rollbackOf(2)).toEqual([]);
    expect(rollbackOf(3)).toStrictEqual([
      {
        code: RegistryCode.Rollback,
        message: "[signers.rollback] the registry ends at sequence 2, below the pinned minimum 3",
        severity: "error",
        seq: 2,
      },
    ]);
  });

  it("a minimum that is no whole non-negative number is an error of its own, whatever the chain reaches", () => {
    const words =
      "[signers.rollback] the pinned checkpoint is not <seq>:<recordHash> (AGBOSS_SIGNERS_CHECKPOINT): the rollback check cannot run, so no approval counts";
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60])
      expect(rollbackOf(bad)).toStrictEqual([
        { code: RegistryCode.Rollback, message: words, severity: "error" },
      ]);
  });

  it("a chain with no records is below any minimum, and ends at -1", () => {
    const chain: Chain = {
      records: [],
      genesisHash: root,
      signers: new Map(),
      byFingerprint: new Map(),
      findings: [],
      hardwareSince: undefined,
    };
    checkPin(chain, { genesisHash: root, minimumSequence: 0 });
    expect(chain.findings).toStrictEqual([
      {
        code: RegistryCode.Rollback,
        message: "[signers.rollback] the registry ends at sequence -1, below the pinned minimum 0",
        severity: "error",
      },
    ]);
  });
});
