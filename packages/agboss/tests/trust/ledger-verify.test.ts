/**
 * #1467 — the verification of a ledger against its registry, batch by batch. Every refusal is one batch made to carry
 * exactly one defect, and the findings are asserted whole: code, words, where, severity.
 */
import { describe, expect, it } from "vitest";
import { batchPayloadOf, lineOfBatch, textToSign, type ItemToSign } from "../../src/trust/batch.js";
import {
  batchFingerprintOf,
  LedgerCode,
  ledgerFinding,
  type LedgerBatch,
} from "../../src/trust/ledger.js";
import { verifyLedger } from "../../src/trust/ledger-verify.js";
import {
  APPROVAL_NAMESPACE,
  SignerRole,
  cutoffDigestOf,
  type RegisteredSigner,
  type VerifiedRegistry,
} from "../../src/trust/registry.js";
import { verifyRegistry } from "../../src/trust/registry-verify.js";
import {
  TestLedger,
  TestRegistry,
  hardwareSigner,
  itemOf,
  itemWithParts,
  must,
  softwareSigner,
  type TestSigner,
} from "./support.js";

const hashOf = (letter: string): string => letter.repeat(64);
const CASE = "case:desk/refund";

const signerOf = (one: TestSigner, role: SignerRole = SignerRole.Approver) => ({
  id: one.id,
  publicKey: one.line,
  role,
  kind: "ssh-key" as const,
});

const open = (
  registry: TestRegistry,
  mode: "hardware" | "ssh-key" | "none" = "hardware",
): VerifiedRegistry => verifyRegistry(registry.text, { genesisHash: registry.genesisHash }, mode);

/** A batch signed by `by`, bound to `registry` unless `bound` says another registry. */
function lineOf(
  by: TestSigner,
  registry: TestRegistry,
  items: readonly ItemToSign[],
  options: {
    batchId: string;
    timestamp?: string;
    bound?: string;
    signer?: string;
    sign?: TestSigner;
    namespace?: string;
  },
): string {
  const payload = batchPayloadOf(
    options.bound ?? registry.genesisHash,
    options.signer ?? by.key.fingerprint,
    options.timestamp ?? "2026-02-01T00:00:00Z",
    items,
    options.batchId,
  );
  return lineOfBatch(
    payload,
    (options.sign ?? by).sign(textToSign(payload), options.namespace ?? APPROVAL_NAMESPACE),
  );
}

describe("the findings of a batch that does not count", () => {
  const alice = hardwareSigner("alice");
  const registry = new TestRegistry(alice);
  const items = [itemOf(CASE, hashOf("a"))];

  it("a key no signer holds: named, and nothing is kept", () => {
    const stranger = hardwareSigner("mallory");
    const result = verifyLedger(
      `${lineOf(stranger, registry, items, { batchId: "b1" })}\n`,
      open(registry),
    );
    expect(result.findings).toStrictEqual([
      {
        code: LedgerCode.UnknownSigner,
        message:
          "[eval.approval-signer-unknown] batch b1: signed by a key no registered signer holds",
        severity: "error",
        batchId: "b1",
      },
    ]);
    expect(result.records.size).toBe(0);
    expect(result.batches).toEqual([]);
  });

  it("a signer who is no approver: named with its id", () => {
    const ci = softwareSigner("ci");
    const reg = new TestRegistry(alice);
    reg.add(alice, ci, SignerRole.Attester);
    const result = verifyLedger(
      `${lineOf(ci, reg, items, { batchId: "b2" })}\n`,
      open(reg),
      "ssh-key",
    );
    expect(result.findings).toStrictEqual([
      {
        code: LedgerCode.WrongRole,
        message: "[eval.approval-signer-role] batch b2: signed by ci, who is not an approver",
        severity: "error",
        batchId: "b2",
      },
    ]);
    expect(result.records.size).toBe(0);
  });

  it("a batch bound to another registry: named, though the signer is known", () => {
    const result = verifyLedger(
      `${lineOf(alice, registry, items, { batchId: "b3", bound: hashOf("9") })}\n`,
      open(registry),
    );
    expect(result.findings).toStrictEqual([
      {
        code: LedgerCode.WrongRegistry,
        message: "[eval.approval-registry-mismatch] batch b3: bound to another registry",
        severity: "error",
        batchId: "b3",
      },
    ]);
  });

  it("a signature that does not verify is named with the word of the failure", () => {
    const line = lineOf(alice, registry, items, { batchId: "b4" });
    const broken = JSON.stringify({
      ...(JSON.parse(line) as LedgerBatch),
      signature: "not a signature",
    });
    expect(verifyLedger(`${broken}\n`, open(registry)).findings).toStrictEqual([
      {
        code: LedgerCode.SignatureInvalid,
        message:
          "[eval.approval-signature-invalid] batch b4: the signature does not verify (malformed)",
        severity: "error",
        batchId: "b4",
      },
    ]);
    const tampered = line.replace(hashOf("a"), hashOf("e"));
    expect(
      verifyLedger(`${tampered}\n`, open(registry)).findings.map((one) => one.message),
    ).toEqual([
      "[eval.approval-signature-invalid] batch b4: the signature does not verify (signature)",
    ]);
  });

  it("a signature made by another key than the one the batch names is named as that key's", () => {
    const bob = hardwareSigner("bob");
    const reg = new TestRegistry(alice);
    reg.add(alice, bob);
    // the batch says alice signed, the signature is bob's: both are in the registry
    const result = verifyLedger(
      `${lineOf(alice, reg, items, { batchId: "b5", sign: bob })}\n`,
      open(reg),
    );
    expect(result.findings).toStrictEqual([
      {
        code: LedgerCode.SignatureInvalid,
        message: "[eval.approval-signature-invalid] batch b5: the signature is another key's",
        severity: "error",
        batchId: "b5",
      },
    ]);
    expect(result.records.size).toBe(0);
  });

  it("a software key under a hardware policy: named; under the levels that allow it, it counts", () => {
    const sam = softwareSigner("sam");
    const root = softwareSigner("root");
    const reg = new TestRegistry(root);
    reg.add(root, sam);
    const text = `${lineOf(sam, reg, items, { batchId: "b6" })}\n`;
    expect(verifyLedger(text, open(reg, "ssh-key"), "hardware").findings).toStrictEqual([
      {
        code: LedgerCode.SignatureLevel,
        message:
          "[eval.approval-signature-level] batch b6: the policy requires a hardware key; sam signed with a software key",
        severity: "error",
        batchId: "b6",
      },
    ]);
    for (const mode of ["ssh-key", "none"] as const) {
      const result = verifyLedger(text, open(reg, "ssh-key"), mode);
      expect(result.findings).toEqual([]);
      expect(result.records.size).toBe(1);
    }
  });

  it("with no level given the policy is hardware", () => {
    const sam = softwareSigner("sam");
    const root = softwareSigner("root");
    const reg = new TestRegistry(root);
    reg.add(root, sam);
    const text = `${lineOf(sam, reg, items, { batchId: "b7" })}\n`;
    expect(verifyLedger(text, open(reg, "ssh-key")).findings.map((one) => one.code)).toEqual([
      LedgerCode.SignatureLevel,
    ]);
  });

  it("a hardware key that was not touched is refused under a hardware policy only, and the touch is asked of the signature", () => {
    const lazy = hardwareSigner("lazy", 0x00);
    const root = softwareSigner("root");
    const reg = new TestRegistry(root);
    reg.add(root, lazy);
    const text = `${lineOf(lazy, reg, items, { batchId: "b8" })}\n`;
    const level = open(reg, "ssh-key");
    expect(verifyLedger(text, level, "hardware").findings.map((one) => one.message)).toEqual([
      "[eval.approval-signature-invalid] batch b8: the signature does not verify (user-presence)",
    ]);
    expect(verifyLedger(text, level, "ssh-key").findings).toEqual([]);
    expect(verifyLedger(text, level, "none").findings).toEqual([]);
  });

  it("a record id that is not the one the content gives is named with the item, and the batch counts for nothing", () => {
    const payload = batchPayloadOf(
      registry.genesisHash,
      alice.key.fingerprint,
      "2026-02-01T00:00:00Z",
      items,
      "b9",
    );
    const forged = { ...payload, entries: [{ ...must(payload.entries[0]), recordId: "r-forged" }] };
    const line = lineOfBatch(forged, alice.sign(textToSign(forged), APPROVAL_NAMESPACE));
    const result = verifyLedger(`${line}\n`, open(registry));
    expect(result.findings).toStrictEqual([
      {
        code: LedgerCode.RecordId,
        message: `[eval.approval-record-id] batch b9: the record id of ${CASE} is not the one its content gives`,
        severity: "error",
        batchId: "b9",
        itemId: CASE,
      },
    ]);
    expect(result.records.size).toBe(0);
    expect(result.batches).toEqual([]);
  });

  it("signed parts that are not the surface their hash names: the item is named and the batch counts for nothing", () => {
    const honest = itemWithParts(CASE, { prompt: hashOf("1"), model: hashOf("2") });
    const diverging = { ...honest, parts: { prompt: hashOf("1"), model: hashOf("3") } };
    const result = verifyLedger(
      `${lineOf(alice, registry, [diverging], { batchId: "b11" })}\n`,
      open(registry),
    );
    expect(result.findings).toStrictEqual([
      {
        code: LedgerCode.PartsMismatch,
        message: `[eval.approval-parts-mismatch] batch b11: the parts of ${CASE} are not the surface its hash names`,
        severity: "error",
        batchId: "b11",
        itemId: CASE,
      },
    ]);
    expect(result.records.size).toBe(0);
    const fine = verifyLedger(
      `${lineOf(alice, registry, [honest], { batchId: "b12" })}\n`,
      open(registry),
    );
    expect(fine.findings).toEqual([]);
    expect(fine.records.size).toBe(1);
  });

  it("an entry with no parts is not held to them: its hash is the signature's", () => {
    const result = verifyLedger(
      `${lineOf(alice, registry, items, { batchId: "b13" })}\n`,
      open(registry),
    );
    expect(result.findings).toEqual([]);
  });

  it("only the forged entry of a batch is named; the batch is refused as a whole", () => {
    const payload = batchPayloadOf(
      registry.genesisHash,
      alice.key.fingerprint,
      "2026-02-01T00:00:00Z",
      [itemOf("case:s/a", hashOf("a")), itemOf("case:s/b", hashOf("b"))],
      "b10",
    );
    const forged = {
      ...payload,
      entries: [must(payload.entries[0]), { ...must(payload.entries[1]), recordId: "r-forged" }],
    };
    const line = lineOfBatch(forged, alice.sign(textToSign(forged), APPROVAL_NAMESPACE));
    const result = verifyLedger(`${line}\n`, open(registry));
    expect(result.findings.map((one) => one.itemId)).toEqual(["case:s/b"]);
    expect(result.records.size).toBe(0);
  });
});

describe("a signer revoked (the cutoff the revocation pins, not a timestamp)", () => {
  const alice = hardwareSigner("alice");
  const bob = hardwareSigner("bob");
  const itemsOf = (letter: string) => [itemOf(CASE, hashOf(letter))];
  const line = (reg: TestRegistry, by: TestSigner, batchId: string, timestamp?: string) =>
    `${lineOf(by, reg, itemsOf("a"), { batchId, ...(timestamp === undefined ? {} : { timestamp }) })}\n`;
  /** What a cutoff names bob's batch `batchId` by: its line as the test signs it, which is the same each time. */
  const fingerprint = (reg: TestRegistry, by: TestSigner, batchId: string): string =>
    batchFingerprintOf(JSON.parse(line(reg, by, batchId)) as LedgerBatch);
  /** The registry in which alice revokes bob, pinning the batches `signed` as what bob had signed. */
  const revoked = (signed: readonly string[] | undefined) => {
    const reg = new TestRegistry(alice);
    reg.add(alice, bob);
    reg.append(alice, {
      op: "revoke",
      signer: signerOf(bob),
      timestamp: "2026-03-01T00:00:00Z",
      ...(signed === undefined
        ? {}
        : { ledgerCutoffDigest: cutoffDigestOf(signed.map((id) => fingerprint(reg, bob, id))) }),
    });
    return reg;
  };

  it("a batch of the key that stands past the cutoff is refused, in words, whatever date it carries", () => {
    const reg = revoked([]);
    for (const timestamp of ["2026-03-01T00:00:01Z", "2026-02-01T00:00:00Z"]) {
      const result = verifyLedger(line(reg, bob, "late", timestamp), open(reg));
      expect(result.findings).toStrictEqual([
        {
          code: LedgerCode.Revoked,
          message:
            "[eval.approval-signer-revoked] batch late: signed by bob's key, revoked by the registry before it",
          severity: "error",
          batchId: "late",
        },
      ]);
      expect(result.records.size).toBe(0);
    }
  });

  it("a batch before the cutoff still counts, and its record is stale by the signer", () => {
    const reg = revoked(["early"]);
    const result = verifyLedger(line(reg, bob, "early"), open(reg));
    expect(result.findings).toEqual([]);
    expect(result.records.size).toBe(1);
    expect([...result.records.values()][0]?.signer.status).toBe("revoked");
  });

  it("the cutoff names a batch by its content: the key cannot rewrite a pre-cutoff line, nor sign another under its id", () => {
    const reg = revoked(["early"]);
    const rewritten = `${lineOf(bob, reg, itemsOf("b"), { batchId: "early" })}\n`;
    const result = verifyLedger(rewritten, open(reg));
    expect(result.findings.map((one) => one.code)).toEqual([LedgerCode.Revoked]);
    expect(result.records.size).toBe(0);
    // the line as pinned, then the same id signed anew after it: the id is refused whole, nothing of it counts
    const both = `${line(reg, bob, "early")}${rewritten}`;
    const twice = verifyLedger(both, open(reg));
    expect(twice.records.size).toBe(0);
    expect(twice.findings.map((one) => one.code)).toEqual([LedgerCode.Malformed]);
  });

  it("a revocation that pins no cutoff refuses every batch of the key, with its own words", () => {
    const reg = revoked(undefined);
    const result = verifyLedger(line(reg, bob, "any"), open(reg));
    expect(result.findings).toStrictEqual([
      {
        code: LedgerCode.Revoked,
        message:
          "[eval.approval-signer-revoked] batch any: bob's key was revoked with no ledgerCutoffDigest",
        severity: "error",
        batchId: "any",
      },
    ]);
    expect(result.records.size).toBe(0);
  });

  it("a batch of the revoked key naming an honest head as the one it replaces pushes nothing out: it is refused first", () => {
    const reg = revoked(["early"]);
    const honest = lineOf(alice, reg, itemsOf("a"), { batchId: "honest" });
    const first = verifyLedger(`${honest}\n`, open(reg));
    const head = must([...first.records.values()][0]);
    const attack = lineOf(bob, reg, [itemOf(CASE, hashOf("b"), [head])], { batchId: "attack" });
    const result = verifyLedger(`${honest}\n${attack}\n`, open(reg));
    expect(result.findings.map((one) => one.code)).toEqual([LedgerCode.Revoked]);
    expect([...result.records.keys()]).toEqual([head.entry.recordId]);
  });

  it("a co-revoked key is held to the cutoff the record pins for it", () => {
    const carol = hardwareSigner("carol");
    const reg = new TestRegistry(alice);
    reg.add(alice, bob);
    reg.add(bob, carol);
    reg.append(alice, {
      op: "revoke",
      signer: signerOf(bob),
      timestamp: "2026-03-01T00:00:00Z",
      ledgerCutoffDigest: cutoffDigestOf([]),
      coRevoke: ["carol"],
      coRevokedCutoffs: { carol: cutoffDigestOf([fingerprint(reg, carol, "kept")]) },
    });
    const text = `${line(reg, carol, "kept")}${line(reg, carol, "after")}`;
    const result = verifyLedger(text, open(reg));
    expect(result.findings.map((one) => one.batchId)).toEqual(["after"]);
    expect([...result.records.values()].map((one) => one.batch.batchId)).toEqual(["kept"]);
  });

  it("only a key that left is held to a cutoff: an active one counts, though its record carries one", () => {
    const reg = revoked([]);
    const verified = open(reg);
    const signers = new Map<string, RegisteredSigner>(verified.signers);
    signers.set("bob", { ...must(signers.get("bob")), status: "active" });
    expect(verifyLedger(line(reg, bob, "later"), { ...verified, signers }).findings).toEqual([]);
  });
});

describe("a registry that does not verify", () => {
  const alice = hardwareSigner("alice");
  const reg = new TestRegistry(alice);
  const line = `${lineOf(alice, reg, [itemOf(CASE, hashOf("a"))], { batchId: "b1" })}\n`;

  it("no approval counts, the registry's first error is quoted, and the ledger's own unreadable lines are kept", () => {
    const wrongRoot = verifyRegistry(reg.text, { genesisHash: hashOf("7") });
    const result = verifyLedger(`junk\n${line}`, wrongRoot);
    expect(result.batches).toEqual([]);
    expect(result.records.size).toBe(0);
    expect(result.findings).toStrictEqual([
      ledgerFinding(LedgerCode.Malformed, "line 1 of the ledger is not a batch record"),
      ledgerFinding(
        LedgerCode.WrongRegistry,
        `the signers' registry does not verify, so no approval counts: ${must(wrongRoot.findings[0]).message}`,
      ),
    ]);
  });

  it("only an error of the registry stops the ledger: a warning (a missing pin) does not", () => {
    const unpinned = verifyRegistry(reg.text);
    expect(unpinned.findings.map((one) => one.severity)).toEqual(["warning"]);
    const result = verifyLedger(line, unpinned);
    expect(result.findings).toEqual([]);
    expect(result.records.size).toBe(1);
    expect(result.batches).toHaveLength(1);
  });

  it("the first error is the one quoted, not a warning before it", () => {
    const registry: VerifiedRegistry = {
      ...verifyRegistry(reg.text, { genesisHash: hashOf("7") }),
      findings: [
        { code: "w" as never, message: "a warning", severity: "warning" },
        { code: "e1" as never, message: "first error", severity: "error" },
        { code: "e2" as never, message: "second error", severity: "error" },
      ],
    };
    expect(verifyLedger(line, registry).findings.map((one) => one.message)).toEqual([
      "[eval.approval-registry-mismatch] the signers' registry does not verify, so no approval counts: first error",
    ]);
  });
});

describe("a signer retired", () => {
  const alice = hardwareSigner("alice");
  const bob = hardwareSigner("bob");

  /** bob signed `signedBefore`; alice retired him pinning the digest of those batches; then bob signed `after`. */
  function retired(
    signedBefore: string[],
    after: string[],
    digestOf: string[] | null = signedBefore,
  ) {
    const reg = new TestRegistry(alice);
    reg.add(alice, bob);
    const lines = [...signedBefore, ...after].map((batchId, at) =>
      lineOf(bob, reg, [itemOf(`case:s/${batchId}`, hashOf("a"))], {
        batchId,
        timestamp: `2026-02-0${String(at + 1)}T00:00:00Z`,
      }),
    );
    // the batches he signed before are named by their fingerprints; a digest of ids that never were is named as it is
    const named = (digestOf ?? []).map((id) => {
      const at = signedBefore.indexOf(id);
      return at < 0 ? id : batchFingerprintOf(JSON.parse(must(lines[at])) as LedgerBatch);
    });
    reg.append(alice, {
      op: "retire",
      signer: signerOf(bob),
      ...(digestOf === null ? {} : { ledgerCutoffDigest: cutoffDigestOf(named) }),
      timestamp: "2026-03-01T00:00:00Z",
    });
    return { reg, text: `${lines.join("\n")}\n` };
  }

  it("what he signed before the retirement counts, and what he signed after it does not, in words", () => {
    const { reg, text } = retired(["one", "two"], ["three"]);
    const result = verifyLedger(text, open(reg));
    expect(result.findings).toStrictEqual([
      {
        code: LedgerCode.Retired,
        message:
          "[eval.approval-signer-retired] batch three: signed by bob's key, retired by the registry before it",
        severity: "error",
        batchId: "three",
      },
    ]);
    expect(result.batches.map((one) => one.batchId)).toEqual(["one", "two"]);
    expect([...result.records.values()].map((one) => one.entry.itemId)).toEqual([
      "case:s/one",
      "case:s/two",
    ]);
  });

  it("a batch of another signer between his is no concern of the cutoff", () => {
    const { reg } = retired(["one"], []);
    const text = `${lineOf(bob, reg, [itemOf("case:s/one", hashOf("a"))], { batchId: "one" })}\n${lineOf(alice, reg, [itemOf("case:s/x", hashOf("a"))], { batchId: "alice-1" })}\n`;
    const result = verifyLedger(text, open(reg));
    expect(result.findings).toEqual([]);
    expect(result.batches.map((one) => one.batchId)).toEqual(["one", "alice-1"]);
  });

  it("with no prefix of his batches matching the digest, none of his counts", () => {
    const { reg, text } = retired(["one", "two"], [], ["ghost"]);
    const result = verifyLedger(text, open(reg));
    expect(result.findings.map((one) => one.batchId)).toEqual(["one", "two"]);
    expect(result.batches).toEqual([]);
    expect(result.records.size).toBe(0);
  });

  it("a digest of no batches at all refuses all of his", () => {
    const { reg, text } = retired([], ["one"]);
    const result = verifyLedger(text, open(reg));
    expect(result.findings.map((one) => one.batchId)).toEqual(["one"]);
  });

  it("a digest of all his batches, when he signed none after, refuses nothing", () => {
    const { reg, text } = retired(["one"], []);
    expect(verifyLedger(text, open(reg)).findings).toEqual([]);
  });

  it("a retirement with no cutoff recorded counts none of his batches, and says why", () => {
    const { reg, text } = retired(["one", "two"], [], null);
    const registry = open(reg);
    const result = verifyLedger(text, {
      ...registry,
      findings: registry.findings.filter((one) => one.severity !== "error"),
    });
    expect(result.findings).toStrictEqual(
      ["one", "two"].map((batchId) => ({
        code: LedgerCode.Retired,
        message: `[eval.approval-signer-retired] batch ${batchId}: bob's key was retired with no ledgerCutoffDigest`,
        severity: "error",
        batchId,
      })),
    );
    expect(result.batches).toEqual([]);
    expect(result.records.size).toBe(0);
  });

  it("with no cutoff, another signer's batches stay", () => {
    const { reg } = retired([], [], null);
    const text = `${lineOf(bob, reg, [itemOf("case:s/b", hashOf("a"))], { batchId: "bob-1" })}\n${lineOf(alice, reg, [itemOf("case:s/a", hashOf("a"))], { batchId: "alice-1" })}\n`;
    const registry = open(reg);
    const result = verifyLedger(text, { ...registry, findings: [] });
    expect(result.findings.map((one) => one.batchId)).toEqual(["bob-1"]);
    expect(result.batches.map((one) => one.batchId)).toEqual(["alice-1"]);
  });
});

describe("the chain of an item", () => {
  const alice = hardwareSigner("alice");

  it("a record that replaces a record of the same item is no finding", () => {
    const ledger = new TestLedger(new TestRegistry(alice));
    ledger.sign(alice, [itemOf(CASE, hashOf("a"))], undefined, "b1");
    const first = [...verifyLedger(ledger.text, open(ledger.registry)).records.values()];
    ledger.sign(alice, [itemOf(CASE, hashOf("b"), first)], undefined, "b2");
    const result = verifyLedger(ledger.text, open(ledger.registry));
    expect(result.findings).toEqual([]);
    expect(result.records.size).toBe(2);
  });

  it("a record that replaces a record of another item is named, with the record it was", () => {
    const ledger = new TestLedger(new TestRegistry(alice));
    ledger.sign(alice, [itemOf("case:s/other", hashOf("a"))], undefined, "b1");
    const other = [...verifyLedger(ledger.text, open(ledger.registry)).records.values()];
    ledger.sign(alice, [itemOf(CASE, hashOf("b"), other)], undefined, "b2");
    const result = verifyLedger(ledger.text, open(ledger.registry));
    const [bad] = [...result.records.values()].filter((one) => one.entry.itemId === CASE);
    expect(result.findings).toStrictEqual([
      {
        code: LedgerCode.ChainBroken,
        message: `[eval.approval-chain-broken] batch b2: the record of ${CASE} replaces ${must(other[0]).entry.recordId}, which is no record of that item`,
        severity: "error",
        batchId: "b2",
        itemId: CASE,
        recordId: must(bad).entry.recordId,
      },
    ]);
  });

  it("a record that replaces a record nobody signed is named", () => {
    const ledger = new TestLedger(new TestRegistry(alice));
    ledger.sign(
      alice,
      [{ ...itemOf(CASE, hashOf("b")), previous: [{ entry: { recordId: "r-nothing" } } as never] }],
      undefined,
      "b1",
    );
    const result = verifyLedger(ledger.text, open(ledger.registry));
    expect(result.findings.map((one) => one.code)).toEqual([LedgerCode.ChainBroken]);
    expect(result.findings[0]?.message).toContain(
      "replaces r-nothing, which is no record of that item",
    );
  });

  it("each of the batches that did not verify leaves no record to chain from", () => {
    const ledger = new TestLedger(new TestRegistry(alice));
    const stranger = hardwareSigner("mallory");
    ledger.sign(stranger, [itemOf(CASE, hashOf("a"))], undefined, "b1");
    const result = verifyLedger(ledger.text, open(ledger.registry));
    expect(result.records.size).toBe(0);
    expect(result.batches).toEqual([]);
    expect(result.findings.map((one) => one.code)).toEqual([LedgerCode.UnknownSigner]);
  });

  it("the batches that verify are listed in file order, the ones that do not left out", () => {
    const bob = hardwareSigner("bob");
    const reg = new TestRegistry(alice);
    reg.add(alice, bob);
    const lines = [
      lineOf(bob, reg, [itemOf("case:s/1", hashOf("a"))], { batchId: "one" }),
      lineOf(hardwareSigner("mallory"), reg, [itemOf("case:s/2", hashOf("a"))], { batchId: "two" }),
      lineOf(alice, reg, [itemOf("case:s/3", hashOf("a"))], { batchId: "three" }),
    ];
    const result = verifyLedger(`${lines.join("\n")}\n`, open(reg));
    expect(result.batches.map((one) => one.batchId)).toEqual(["one", "three"]);
    expect([...result.records.values()].map((one) => one.entry.itemId)).toEqual([
      "case:s/1",
      "case:s/3",
    ]);
  });
});
