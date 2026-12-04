/**
 * #1467 — the approval ledger and the signers' registry. Each acceptance criterion of the ticket is a
 * test in which the gate must not pass; the keys are made for the tests and thrown away.
 */
import { describe, expect, it } from "vitest";
import {
  batchPayloadOf,
  groupChanges,
  lineOfBatch,
  textToSign,
  waitingOf,
} from "../../src/trust/batch.js";
import { batchFingerprintOf, ChangeKind, LedgerCode } from "../../src/trust/ledger.js";
import {
  ItemState,
  deriveStates,
  findingsOfStatuses,
  headsOf,
  notAppendedFindings,
} from "../../src/trust/ledger-state.js";
import { verifyLedger } from "../../src/trust/ledger-verify.js";
import {
  APPROVAL_NAMESPACE,
  RegistryCode,
  SIGNERS_NAMESPACE,
  SignerRole,
  cutoffDigestOf,
} from "../../src/trust/registry.js";
import { verifyRegistry } from "../../src/trust/registry-verify.js";
import {
  TestLedger,
  TestRegistry,
  hardwareSigner,
  itemOf,
  must,
  itemWithParts,
  softwareSigner,
} from "./support.js";

const CASE = "case:desk/refund";
const hashOf = (letter: string): string => letter.repeat(64);

function project() {
  const alice = hardwareSigner("alice");
  const bob = hardwareSigner("bob");
  const registry = new TestRegistry(alice);
  registry.add(alice, bob);
  const ledger = new TestLedger(registry);
  return { alice, bob, registry, ledger };
}

const open = (registry: TestRegistry, pin = true) =>
  verifyRegistry(registry.text, pin ? { genesisHash: registry.genesisHash } : {});

const statesOf = (ledger: TestLedger, items: Record<string, string>) => {
  const verified = verifyLedger(ledger.text, open(ledger.registry));
  return deriveStates(
    verified,
    Object.entries(items).map(([itemId, hash]) => ({ itemId, hash })),
  );
};

const errors = (list: readonly { severity: string }[]): number =>
  list.filter((one) => one.severity === "error").length;

describe("a signed ledger derives approval (AC1, AC2, AC3, AC4, AC10)", () => {
  it("AC2: one touch signs three items; the gate passes", () => {
    const { alice, ledger } = project();
    ledger.sign(alice, [
      itemOf("case:s/a", hashOf("a")),
      itemOf("case:s/b", hashOf("b")),
      itemOf("judge:j", hashOf("c")),
    ]);
    const states = statesOf(ledger, {
      "case:s/a": hashOf("a"),
      "case:s/b": hashOf("b"),
      "judge:j": hashOf("c"),
    });
    expect(states.map((one) => one.state)).toEqual([
      ItemState.Approved,
      ItemState.Approved,
      ItemState.Approved,
    ]);
    expect(findingsOfStatuses(states, { hasBaseline: true })).toEqual([]);
  });

  it("AC1: an edit makes the item stale by itself; nothing is signed by a shell with no key", () => {
    const { alice, ledger } = project();
    ledger.sign(alice, [itemOf(CASE, hashOf("a"))]);
    const [one] = statesOf(ledger, { [CASE]: hashOf("b") });
    expect(one?.state).toBe(ItemState.Stale);
    const found = findingsOfStatuses([must(one)], { hasBaseline: true });
    expect(found.map((f) => f.code)).toEqual([LedgerCode.Stale]);
    expect(found[0]?.message).toContain(must(must(one).heads[0]).entry.recordId);
  });

  it("AC3: a case with no approval is reported when the project has a baseline, and only noticed when it has none", () => {
    const { ledger } = project();
    const states = statesOf(ledger, { [CASE]: hashOf("a") });
    expect(states[0]?.state).toBe(ItemState.Draft);
    expect(findingsOfStatuses(states, { hasBaseline: true })[0]).toMatchObject({
      code: LedgerCode.Unsigned,
      severity: "error",
    });
    expect(findingsOfStatuses(states, { hasBaseline: false })[0]).toMatchObject({
      code: LedgerCode.Unsigned,
      severity: "warning",
    });
  });

  it("AC4: an approved case removed with no retirement record is orphaned; a retirement record settles it", () => {
    const { alice, ledger } = project();
    ledger.sign(alice, [itemOf(CASE, hashOf("a"))]);
    expect(statesOf(ledger, {})[0]?.state).toBe(ItemState.Orphaned);
    const head = [...verifyLedger(ledger.text, open(ledger.registry)).records.values()];
    ledger.sign(alice, [
      itemOf(CASE, hashOf("a"), head, { changeKind: ChangeKind.Retire, reason: "obsolete" }),
    ]);
    expect(statesOf(ledger, {})[0]?.state).toBe(ItemState.Retired);
  });

  it("AC10: an item put back to a content once approved is stale, and the record in force is named", () => {
    const { alice, ledger } = project();
    ledger.sign(alice, [itemOf(CASE, hashOf("a"))]);
    const first = [...verifyLedger(ledger.text, open(ledger.registry)).records.values()];
    ledger.sign(alice, [itemOf(CASE, hashOf("b"), first)]);
    const states = statesOf(ledger, { [CASE]: hashOf("a") });
    expect(states[0]?.state).toBe(ItemState.Stale);
    const verified = verifyLedger(ledger.text, open(ledger.registry));
    const head = must(must(headsOf(verified.records).get(CASE))[0]);
    expect(head.entry.surfaceHash).toBe(hashOf("b"));
    expect(findingsOfStatuses(states, { hasBaseline: true })[0]?.message).toContain(
      head.entry.recordId,
    );
  });
});

describe("what verification refuses (AC5, AC6, AC7, hardware policy)", () => {
  it("AC5: a record signed by a key outside the registry counts for nothing and is reported", () => {
    const { ledger } = project();
    const stranger = hardwareSigner("mallory");
    ledger.sign(stranger, [itemOf(CASE, hashOf("a"))]);
    const verified = verifyLedger(ledger.text, open(ledger.registry));
    expect(verified.records.size).toBe(0);
    expect(verified.findings.map((f) => f.code)).toEqual([LedgerCode.UnknownSigner]);
    expect(statesOf(ledger, { [CASE]: hashOf("a") })[0]?.state).toBe(ItemState.Draft);
  });

  it("AC5: a forged signature, a changed entry and a batch bound to another registry fail", () => {
    const { alice, ledger } = project();
    ledger.sign(alice, [itemOf(CASE, hashOf("a"))]);
    const tampered = ledger.text.replace(hashOf("a"), hashOf("f"));
    const verified = verifyLedger(tampered, open(ledger.registry));
    expect(verified.findings.map((f) => f.code)).toEqual([LedgerCode.SignatureInvalid]);
    // a record id that is not the one its content gives, though the batch is signed: refused too
    const forged = batchPayloadOf(
      ledger.registry.genesisHash,
      alice.key.fingerprint,
      "2026-02-01T00:00:00Z",
      [itemOf(CASE, hashOf("a"))],
    );
    const reSigned = lineOfBatch(
      { ...forged, entries: [{ ...must(forged.entries[0]), recordId: "r-forged" }] },
      alice.sign(
        textToSign({ ...forged, entries: [{ ...must(forged.entries[0]), recordId: "r-forged" }] }),
        APPROVAL_NAMESPACE,
      ),
    );
    expect(
      verifyLedger(`${reSigned}\n`, open(ledger.registry)).findings.map((f) => f.code),
    ).toEqual([LedgerCode.RecordId]);
    const other = project();
    other.ledger.sign(other.alice, [itemOf(CASE, hashOf("a"))]);
    // another repository's batch, signed by a key this registry does not hold, and bound to its own genesis
    expect(verifyLedger(other.ledger.text, open(ledger.registry)).records.size).toBe(0);
    // a batch whose payload is bound to another registry even though its signer is known
    const payload = batchPayloadOf(hashOf("9"), alice.key.fingerprint, "2026-02-01T00:00:00Z", [
      itemOf(CASE, hashOf("a")),
    ]);
    const line = lineOfBatch(payload, alice.sign(textToSign(payload), APPROVAL_NAMESPACE));
    expect(verifyLedger(`${line}\n`, open(ledger.registry)).findings.map((f) => f.code)).toEqual([
      LedgerCode.WrongRegistry,
    ]);
  });

  it("a signature made for another role does not approve: the namespace separates them", () => {
    const { alice, ledger } = project();
    const payload = batchPayloadOf(
      ledger.registry.genesisHash,
      alice.key.fingerprint,
      "2026-02-01T00:00:00Z",
      [itemOf(CASE, hashOf("a"))],
    );
    const line = lineOfBatch(payload, alice.sign(textToSign(payload), SIGNERS_NAMESPACE));
    expect(verifyLedger(`${line}\n`, open(ledger.registry)).findings.map((f) => f.code)).toEqual([
      LedgerCode.SignatureInvalid,
    ]);
  });

  it("a hardware-key policy refuses a software key and a key that was not touched", () => {
    const soft = softwareSigner("sam");
    const lazy = hardwareSigner("lazy", 0x00);
    const root = softwareSigner("root");
    const registry = new TestRegistry(root);
    registry.add(root, soft);
    registry.add(root, lazy);
    const ledger = new TestLedger(registry);
    ledger.sign(soft, [itemOf("case:s/a", hashOf("a"))]);
    ledger.sign(lazy, [itemOf("case:s/b", hashOf("b"))]);
    const level = verifyRegistry(registry.text, { genesisHash: registry.genesisHash }, "ssh-key");
    const strict = verifyLedger(ledger.text, level, "hardware");
    expect(strict.records.size).toBe(0);
    expect(strict.findings.map((f) => f.code)).toEqual([
      LedgerCode.SignatureLevel,
      LedgerCode.SignatureInvalid,
    ]);
    expect(strict.findings.some((f) => f.message.includes("user-presence"))).toBe(true);
    // a software-key policy accepts both, the project having been told what that does not protect against
    expect(verifyLedger(ledger.text, level, "ssh-key").records.size).toBe(2);
  });

  it("only an approver approves: an attester's and a custodian's batches are refused", () => {
    const alice = hardwareSigner("alice");
    const ci = softwareSigner("ci");
    const registry = new TestRegistry(alice);
    registry.add(alice, ci, SignerRole.Attester);
    const ledger = new TestLedger(registry);
    ledger.sign(ci, [itemOf(CASE, hashOf("a"))]);
    expect(
      verifyLedger(ledger.text, open(registry), "ssh-key").findings.map((f) => f.code),
    ).toEqual([LedgerCode.WrongRole]);
  });

  it("AC6: an agent appends its own key to the registry: the record that no approver signed is named", () => {
    const { registry } = project();
    const agent = softwareSigner("agent");
    registry.add(agent, agent);
    const verified = open(registry);
    const bad = verified.findings.filter((f) => f.severity === "error");
    expect(bad.map((f) => f.code)).toContain(RegistryCode.NotApprover);
    expect(bad.find((f) => f.code === RegistryCode.NotApprover)?.seq).toBe(2);
  });

  it("AC7: a registry and a ledger replaced whole fail against the pinned root", () => {
    const { registry } = project();
    const agent = softwareSigner("agent");
    const mine = new TestRegistry(agent);
    const verified = verifyRegistry(mine.text, { genesisHash: registry.genesisHash });
    expect(verified.findings.map((f) => f.code)).toContain(RegistryCode.RootMismatch);
    expect(verified.findings.find((f) => f.code === RegistryCode.RootMismatch)?.message).toContain(
      mine.genesisHash,
    );
    // with no pin the gate says it is missing, as a warning
    const unpinned = verifyRegistry(registry.text);
    expect(unpinned.findings.map((f) => f.code)).toEqual([RegistryCode.Unpinned]);
    expect(errors(unpinned.findings)).toBe(0);
  });

  it("a registry rolled back below the pinned minimum sequence fails; a gap and a broken chain fail", () => {
    const { registry } = project();
    expect(
      verifyRegistry(registry.text, {
        genesisHash: registry.genesisHash,
        minimumSequence: 5,
      }).findings.map((f) => f.code),
    ).toContain(RegistryCode.Rollback);
    const lines = registry.text.trim().split("\n");
    expect(
      verifyRegistry(`${must(lines[0])}\n`, {
        genesisHash: registry.genesisHash,
        minimumSequence: 1,
      }).findings.map((f) => f.code),
    ).toContain(RegistryCode.Rollback);
    const altered = JSON.parse(must(lines[1])) as { timestamp: string };
    altered.timestamp = "2030-01-01T00:00:00Z";
    expect(
      verifyRegistry(`${must(lines[0])}\n${JSON.stringify(altered)}\n`, {
        genesisHash: registry.genesisHash,
      }).findings.map((f) => f.code),
    ).toContain(RegistryCode.Signature);
    expect(verifyRegistry(`${must(lines[1])}\n`, {}).findings.map((f) => f.code)).toContain(
      RegistryCode.Sequence,
    );
  });
});

describe("a lost key (AC8) and the two ways a signer leaves", () => {
  it("AC8: a second approver revokes the lost key and adds a new one; the ledger verifies again", () => {
    const { alice, bob, registry, ledger } = project();
    const signed = ledger.sign(alice, [itemOf(CASE, hashOf("a"))]);
    const alice2 = hardwareSigner("alice-2");
    registry.append(bob, {
      op: "revoke",
      signer: { id: "alice", publicKey: alice.line, role: SignerRole.Approver, kind: "ssh-key" },
      reaffirm: ["bob"],
      ledgerCutoffDigest: cutoffDigestOf(ledger.fingerprints(signed)),
      timestamp: "2026-03-01T00:00:00Z",
    });
    registry.add(bob, alice2);
    const verified = open(registry);
    expect(errors(verified.findings)).toBe(0);
    // alice's active approval is stale until a live approver signs again
    const ledgerState = verifyLedger(ledger.text, verified);
    expect(deriveStates(ledgerState, [{ itemId: CASE, hash: hashOf("a") }])[0]).toMatchObject({
      state: ItemState.Stale,
      why: "signer-revoked",
    });
    ledger.sign(bob, [itemOf(CASE, hashOf("a"), [...ledgerState.records.values()])]);
    expect(
      deriveStates(verifyLedger(ledger.text, verified), [{ itemId: CASE, hash: hashOf("a") }])[0]
        ?.state,
    ).toBe(ItemState.Approved);
  });

  it("a revoked key's older, already superseded links stay intact", () => {
    const { alice, bob, registry, ledger } = project();
    ledger.sign(alice, [itemOf(CASE, hashOf("a"))]);
    const first = [...verifyLedger(ledger.text, open(registry)).records.values()];
    ledger.sign(bob, [itemOf(CASE, hashOf("b"), first)]);
    registry.append(bob, {
      op: "revoke",
      signer: { id: "alice", publicKey: alice.line, role: SignerRole.Approver, kind: "ssh-key" },
      reaffirm: ["bob"],
      timestamp: "2026-03-01T00:00:00Z",
    });
    const states = deriveStates(verifyLedger(ledger.text, open(registry)), [
      { itemId: CASE, hash: hashOf("b") },
    ]);
    expect(states[0]?.state).toBe(ItemState.Approved);
  });

  it("a revoke must co-revoke or reaffirm every signer the revoked key added", () => {
    const { alice, bob, registry } = project();
    registry.append(bob, {
      op: "revoke",
      signer: { id: "alice", publicKey: alice.line, role: SignerRole.Approver, kind: "ssh-key" },
      timestamp: "2026-03-01T00:00:00Z",
    });
    // alice added bob; revoking alice without a word about bob leaves the registry open to a recursive collapse
    expect(open(registry).findings.map((f) => f.code)).toContain(RegistryCode.CoRevoke);
  });

  it("a revoked key cannot sign a registry record afterwards", () => {
    const { alice, bob, registry } = project();
    registry.append(bob, {
      op: "revoke",
      signer: { id: "alice", publicKey: alice.line, role: SignerRole.Approver, kind: "ssh-key" },
      reaffirm: ["bob"],
      timestamp: "2026-03-01T00:00:00Z",
    });
    registry.add(alice, hardwareSigner("late"));
    expect(open(registry).findings.map((f) => f.code)).toContain(RegistryCode.NotApprover);
  });

  it("retire: what the key signed before stays valid, a line it signs after is refused (offline backdating included)", () => {
    const { alice, bob, registry, ledger } = project();
    const before = ledger.sign(alice, [itemOf("case:s/a", hashOf("a"))], "2026-02-01T00:00:00Z");
    registry.append(bob, {
      op: "retire",
      signer: { id: "alice", publicKey: alice.line, role: SignerRole.Approver, kind: "ssh-key" },
      ledgerCutoffDigest: cutoffDigestOf(ledger.fingerprints(before)),
      timestamp: "2026-03-01T00:00:00Z",
    });
    const retired = open(registry);
    expect(errors(retired.findings)).toBe(0);
    expect(verifyLedger(ledger.text, retired).records.size).toBe(1);
    // a line alice's key signs afterwards, its timestamp backdated to before the retirement
    ledger.sign(alice, [itemOf("case:s/b", hashOf("b"))], "2026-01-15T00:00:00Z");
    const after = verifyLedger(ledger.text, retired);
    expect(after.records.size).toBe(1);
    expect(after.findings.map((f) => f.code)).toEqual([LedgerCode.Retired]);
  });
});

describe("a branch only appends, and branches merge (AC11, AC12)", () => {
  it("AC11: removing the latest record, or a retirement record, fails naming the base's batch", () => {
    const { alice, ledger } = project();
    ledger.sign(alice, [itemOf("case:s/a", hashOf("a"))]);
    const base = ledger.text;
    const second = ledger.sign(alice, [itemOf("case:s/b", hashOf("b"))]);
    const branch = `${must(ledger.lines[0])}\n`;
    const found = notAppendedFindings(ledger.text, branch);
    expect(found.map((f) => f.code)).toEqual([LedgerCode.NotAppended]);
    expect(found[0]?.batchId).toBe(second);
    expect(notAppendedFindings(base, ledger.text)).toEqual([]);
    expect(notAppendedFindings(base, "")).toHaveLength(1);
  });

  it("AC12: two branches that signed different cases merge as a union with no new signature and no fork", () => {
    const { alice, bob, ledger } = project();
    ledger.sign(alice, [itemOf("case:s/a", hashOf("a"))]);
    const onMain = [...ledger.lines];
    const branchOne = new TestLedger(ledger.registry);
    branchOne.lines.push(...onMain);
    branchOne.sign(alice, [itemOf("case:s/b", hashOf("b"))]);
    const branchTwo = new TestLedger(ledger.registry);
    branchTwo.lines.push(...onMain);
    branchTwo.sign(bob, [itemOf("case:s/c", hashOf("c"))]);
    const merged = [...new Set([...branchOne.lines, ...branchTwo.lines])].join("\n");
    const verified = verifyLedger(merged, open(ledger.registry));
    const states = deriveStates(verified, [
      { itemId: "case:s/a", hash: hashOf("a") },
      { itemId: "case:s/b", hash: hashOf("b") },
      { itemId: "case:s/c", hash: hashOf("c") },
    ]);
    expect(states.map((s) => s.state)).toEqual([
      ItemState.Approved,
      ItemState.Approved,
      ItemState.Approved,
    ]);
    expect(verified.findings).toEqual([]);
  });

  it("AC12: two branches that signed the same case leave a fork; one signature naming both heads closes it", () => {
    const { alice, bob, ledger } = project();
    ledger.sign(alice, [itemOf(CASE, hashOf("a"))]);
    const onMain = [...ledger.lines];
    const base = [...verifyLedger(ledger.text, open(ledger.registry)).records.values()];
    const one = new TestLedger(ledger.registry);
    one.lines.push(...onMain);
    one.sign(alice, [itemOf(CASE, hashOf("b"), base)]);
    const two = new TestLedger(ledger.registry);
    two.lines.push(...onMain);
    two.sign(bob, [itemOf(CASE, hashOf("c"), base)]);
    const merged = new TestLedger(ledger.registry);
    merged.lines.push(...new Set([...one.lines, ...two.lines]));
    const forked = verifyLedger(merged.text, open(ledger.registry));
    const states = deriveStates(forked, [{ itemId: CASE, hash: hashOf("c") }]);
    expect(states[0]?.state).toBe(ItemState.Forked);
    expect(findingsOfStatuses(states, { hasBaseline: true })[0]?.code).toBe(LedgerCode.Forked);
    merged.sign(alice, [itemOf(CASE, hashOf("c"), must(states[0]).heads)]);
    const closed = verifyLedger(merged.text, open(ledger.registry));
    expect(deriveStates(closed, [{ itemId: CASE, hash: hashOf("c") }])[0]?.state).toBe(
      ItemState.Approved,
    );
  });

  it("a record that replaces a record of another item is a broken chain", () => {
    const { alice, ledger } = project();
    ledger.sign(alice, [itemOf("case:s/a", hashOf("a"))]);
    const a = [...verifyLedger(ledger.text, open(ledger.registry)).records.values()];
    ledger.sign(alice, [itemOf("case:s/b", hashOf("b"), a)]);
    expect(verifyLedger(ledger.text, open(ledger.registry)).findings.map((f) => f.code)).toEqual([
      LedgerCode.ChainBroken,
    ]);
  });
});

describe("one touch signs a batch of hundreds, read as a few things (AC13)", () => {
  it("800 stale items with three distinct changes are three groups, each with its count and its items", () => {
    const states = Array.from({ length: 800 }, (_unused, at) => {
      const change = at % 8 === 0 ? "world" : at % 4 === 0 ? "expectedStatus" : "turns";
      const before = { turns: hashOf("1"), world: hashOf("2"), expectedStatus: hashOf("3") };
      return {
        itemId: `case:s/c${String(at)}`,
        itemKind: "case",
        state: ItemState.Stale,
        parts: { ...before, [change]: hashOf("9") },
        before,
        since: "2026-01-01T00:00:00Z",
      };
    });
    const groups = groupChanges(states);
    expect(groups).toHaveLength(3);
    expect(groups.map((g) => g.count).reduce((a, b) => a + b, 0)).toBe(800);
    expect(groups.map((g) => g.parts.join(","))).toEqual(["turns", "expectedStatus", "world"]);
    expect(groups[0]?.itemIds).toHaveLength(600);
  });

  it("new items are one group however many; a removed one is its own", () => {
    const drafts = Array.from({ length: 5 }, (_unused, at) => ({
      itemId: `case:s/n${String(at)}`,
      itemKind: "case",
      state: ItemState.Draft,
      parts: { turns: hashOf(String(at)) },
    }));
    expect(groupChanges(drafts)).toHaveLength(1);
    expect(
      groupChanges([
        ...drafts,
        { itemId: "case:s/x", itemKind: "case", state: ItemState.Orphaned },
      ]),
    ).toHaveLength(2);
  });

  it("waitingOf reads the parts the last approval recorded and says since when", () => {
    const { alice, ledger } = project();
    ledger.sign(alice, [itemWithParts(CASE, { turns: hashOf("1") })], "2026-02-03T00:00:00Z");
    const states = statesOf(ledger, { [CASE]: hashOf("b") });
    const waiting = waitingOf(
      states,
      new Map([[CASE, { kind: "case", parts: { turns: hashOf("2") } }]]),
    );
    expect(waiting[0]).toMatchObject({
      itemId: CASE,
      state: ItemState.Stale,
      since: "2026-02-03T00:00:00Z",
      before: { turns: hashOf("1") },
    });
    expect(groupChanges(waiting)[0]?.parts).toEqual(["turns"]);
  });
});

describe("review round: no fail-open (#1467)", () => {
  it("a revoked signer's retirement at the head is stale, not retired", () => {
    const { alice, bob, registry, ledger } = project();
    ledger.sign(alice, [itemOf(CASE, hashOf("a"))]);
    const first = [...verifyLedger(ledger.text, open(registry)).records.values()];
    ledger.sign(alice, [itemOf(CASE, hashOf("a"), first, { changeKind: ChangeKind.Retire })]);
    registry.append(bob, {
      op: "revoke",
      signer: { id: "alice", publicKey: alice.line, role: SignerRole.Approver, kind: "ssh-key" },
      reaffirm: ["bob"],
      ledgerCutoffDigest: cutoffDigestOf(
        verifyLedger(ledger.text, open(registry)).batches.map(batchFingerprintOf),
      ),
      timestamp: "2026-03-01T00:00:00Z",
    });
    const states = deriveStates(verifyLedger(ledger.text, open(registry)), [
      { itemId: CASE, hash: hashOf("a") },
    ]);
    expect(states[0]?.state).toBe(ItemState.Stale);
  });

  it("a retired signer with no cutoff digest has none of its batches counted", () => {
    const { alice, bob, registry, ledger } = project();
    ledger.sign(alice, [itemOf(CASE, hashOf("a"))]);
    registry.append(bob, {
      op: "retire",
      signer: { id: "alice", publicKey: alice.line, role: SignerRole.Approver, kind: "ssh-key" },
      timestamp: "2026-03-01T00:00:00Z",
    });
    const verified = verifyLedger(
      ledger.text,
      verifyRegistry(registry.text, { genesisHash: registry.genesisHash }),
    );
    expect(verified.records.size).toBe(0);
  });

  it("a record whose signer is no approver changes nobody's standing, and a registry with errors approves nothing", () => {
    const { alice, registry } = project();
    const agent = softwareSigner("agent");
    registry.add(agent, agent);
    const verified = open(registry);
    expect(verified.signers.has("agent")).toBe(false);
    const ledger = new TestLedger(registry);
    ledger.sign(alice, [itemOf(CASE, hashOf("a"))]);
    expect(verifyLedger(ledger.text, verified).records.size).toBe(0);
  });
});
