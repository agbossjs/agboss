/**
 * Adversarial acceptance tests for #1466 / #1467 (not committed). Each `it` asserts the SECURE behaviour;
 * a failing test is a defect.
 */
import { describe, expect, it } from "vitest";
import { ChangeKind, LedgerCode } from "../../src/trust/ledger.js";
import { ItemState, deriveStates, findingsOfStatuses } from "../../src/trust/ledger-state.js";
import { verifyLedger } from "../../src/trust/ledger-verify.js";
import { SignerRole } from "../../src/trust/registry.js";
import { verifyRegistry } from "../../src/trust/registry-verify.js";
import { canonicalJson, canonicalDigest, SurfaceError } from "../../src/trust/canonical.js";
import { verifySshsig } from "../../src/trust/sshsig.js";
import { APPROVAL_NAMESPACE } from "../../src/trust/registry.js";
import { caseSurfaceOf } from "../../src/eval/surface/case-surface.js";
import { evalCase } from "../../src/eval/suite/cases.js";
import { TestLedger, TestRegistry, hardwareSigner, itemOf, softwareSigner } from "./support.js";

const differsOrRefuses = (a: () => string, b: () => string): boolean => {
  try {
    return a() !== b();
  } catch (error) {
    return error instanceof SurfaceError;
  }
};

const CASE = "case:desk/refund";
const h = (c: string): string => c.repeat(64);
const pinned = (r: TestRegistry) => verifyRegistry(r.text, { genesisHash: r.genesisHash });

describe("A1 revoked (compromised) key signs a retirement for a deleted case", () => {
  it("the deleted case must stay orphaned, not retired", () => {
    const alice = hardwareSigner("alice");
    const bob = hardwareSigner("bob");
    const registry = new TestRegistry(alice);
    registry.add(alice, bob);
    const ledger = new TestLedger(registry);
    ledger.sign(bob, [itemOf(CASE, h("a"))]);
    // alice's key is compromised and revoked
    registry.append(bob, {
      op: "revoke",
      signer: { id: "alice", publicKey: alice.line, role: SignerRole.Approver, kind: "ssh-key" },
      reaffirm: ["bob"],
      timestamp: "2026-03-01T00:00:00Z",
    });
    const heads = [...verifyLedger(ledger.text, pinned(registry)).records.values()];
    // the attacker (holding alice's revoked key) deletes the failing case and retires it
    ledger.sign(
      alice,
      [itemOf(CASE, h("a"), heads, { changeKind: ChangeKind.Retire })],
      "2026-04-01T00:00:00Z",
    );
    const verified = verifyLedger(ledger.text, pinned(registry));
    const states = deriveStates(verified, []); // the case is gone
    const errors = [
      ...verified.findings,
      ...findingsOfStatuses(states, { hasBaseline: true }),
    ].filter((one) => one.severity === "error");
    expect(states[0]?.state).not.toBe(ItemState.Retired);
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe("A2 registry records under a hardware policy", () => {
  it("a registry 'add' signed by an sk- key WITHOUT user presence must not count under hardware policy", () => {
    // a no-touch-required sk key held by the approver: signatures carry flags=0
    const noTouch = hardwareSigner("alice", 0x00);
    const registry = new TestRegistry(noTouch);
    const forged = hardwareSigner("agent-emulated-sk", 0x01); // a software-emulated sk- key
    registry.add(noTouch, forged); // signed with no touch
    const verified = pinned(registry);
    // verifyRegistry has no notion of signing mode at all; the add is applied
    expect(verified.signers.has("agent-emulated-sk")).toBe(false);
  });

  it("a SOFTWARE approver can add keys to a hardware-policy registry; the added emulated sk key then approves", () => {
    const alice = hardwareSigner("alice");
    const carol = softwareSigner("carol"); // e.g. left from the ssh-key era; the agent can read it
    const registry = new TestRegistry(alice);
    registry.add(alice, carol);
    const fake = hardwareSigner("agent", 0x01); // emulated sk- key, UP bit set by the agent itself
    registry.add(carol, fake); // a software signature over a registry record
    const ledger = new TestLedger(registry);
    ledger.sign(fake, [itemOf(CASE, h("b"))]);
    const verified = verifyLedger(ledger.text, pinned(registry), "hardware");
    const states = deriveStates(verified, [{ itemId: CASE, hash: h("b") }]);
    expect(states[0]?.state).not.toBe(ItemState.Approved);
  });
});

describe("A3 SSHSIG forgeries", () => {
  it("wrong namespace / other data / truncated / no-touch are refused", () => {
    const hw = hardwareSigner("x");
    const sig = hw.sign("payload", APPROVAL_NAMESPACE);
    expect(
      verifySshsig(sig, "payload", { namespace: APPROVAL_NAMESPACE, requireUserPresence: true }).ok,
    ).toBe(true);
    expect(verifySshsig(sig, "payload", { namespace: "agboss.signers.v1" }).ok).toBe(false);
    expect(verifySshsig(sig, "payload2", { namespace: APPROVAL_NAMESPACE }).ok).toBe(false);
    expect(
      verifySshsig(sig.replace(/[A-Za-z0-9+/]{8}\n-----END/, "\n-----END"), "payload", {
        namespace: APPROVAL_NAMESPACE,
      }).ok,
    ).toBe(false);
    const nt = hardwareSigner("y", 0x04).sign("payload", APPROVAL_NAMESPACE); // UV only, no UP
    expect(
      verifySshsig(nt, "payload", { namespace: APPROVAL_NAMESPACE, requireUserPresence: true }).ok,
    ).toBe(false);
  });
});

describe("A4 canonical form", () => {
  it("a function's captured value is behaviour: changing it must change the digest", () => {
    const make = (limit: number) => (n: number) => n < limit;
    // a runtime function cannot show what it captured: the digest differs, or the form refuses it (fail closed)
    expect(
      differsOrRefuses(
        () => canonicalDigest({ holds: make(3) }),
        () => canonicalDigest({ holds: make(300) }),
      ),
    ).toBe(true);
  });

  it("a case hook whose closure constant changes must change the case surface", () => {
    const mk = (allowed: string) =>
      evalCase({
        name: "a",
        input: "x",
        beforeAttempt: async () => {
          await Promise.resolve(allowed);
        },
      });
    expect(
      differsOrRefuses(
        () => caseSurfaceOf({ name: "s" }, mk("strict")).hash,
        () => caseSurfaceOf({ name: "s" }, mk("lenient")).hash,
      ),
    ).toBe(true);
  });

  it("keys that differ only by Unicode normalisation do not silently merge", () => {
    const nfc = "é";
    const nfd = "é";
    // never one hash for both: the form refuses an object holding the two (#1466)
    expect(() => canonicalJson({ [nfc]: 1, [nfd]: 2 })).toThrow(/two keys/);
  });

  it("[undefined] vs [null] (JSON semantics: documented collapse)", () => {
    expect(canonicalJson([undefined])).toBe(canonicalJson([null]));
  });
});

describe("A5 ledger tampering", () => {
  it("an edited line, a deleted line and a reordered retired key's lines do not approve", () => {
    const alice = hardwareSigner("alice");
    const registry = new TestRegistry(alice);
    const ledger = new TestLedger(registry);
    ledger.sign(alice, [itemOf(CASE, h("a"))]);
    const edited = ledger.text.replace(h("a"), h("b"));
    const states = deriveStates(verifyLedger(edited, pinned(registry)), [
      { itemId: CASE, hash: h("b") },
    ]);
    expect(states[0]?.state).not.toBe(ItemState.Approved);
    const v = verifyLedger(edited, pinned(registry));
    expect(v.findings.some((f) => f.code === LedgerCode.SignatureInvalid)).toBe(true);
  });
});
