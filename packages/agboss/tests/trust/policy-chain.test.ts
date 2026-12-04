/** #1467 / #1466 decision 11 — more of the policy walk: the declared start, a fork closed by a merge, a retirement in the middle of the chain. */
import { describe, expect, it } from "vitest";
import { canonicalDigest } from "../../src/trust/canonical.js";
import { ChangeKind, type SigningMode } from "../../src/trust/ledger.js";
import { headsOf } from "../../src/trust/ledger-state.js";
import { verifyLedger } from "../../src/trust/ledger-verify.js";
import { approvedSigningLevelOf } from "../../src/trust/policy-level.js";
import { verifyRegistry } from "../../src/trust/registry-verify.js";
import {
  TestLedger,
  TestRegistry,
  hardwareSigner,
  itemOf,
  must,
  softwareSigner,
} from "./support.js";

const POLICY = "project-policy";
const hashOf = (letter: string): string => letter.repeat(64);
const part = (level: SigningMode) => ({ signature: canonicalDigest(level) });

function project() {
  const hw = hardwareSigner("alice");
  const soft = softwareSigner("sam");
  const registry = new TestRegistry(soft);
  registry.add(soft, hw);
  const ledger = new TestLedger(registry);
  const verified = () =>
    verifyRegistry(registry.text, { genesisHash: registry.genesisHash }, "ssh-key");
  const records = () => [...verifyLedger(ledger.text, verified(), "none").records.values()];
  const head = () =>
    must(headsOf(verifyLedger(ledger.text, verified(), "none").records).get(POLICY)?.[0]);
  return { hw, soft, ledger, records, head, verified };
}

describe("the level the policy starts from", () => {
  it("is hardware unless the caller says another: a first approval is held to it", () => {
    const p = project();
    p.ledger.sign(p.soft, [itemOf(POLICY, hashOf("a"), [], { parts: part("none") })]);
    expect(approvedSigningLevelOf(p.ledger.text, p.verified())).toBe("hardware");
    expect(approvedSigningLevelOf(p.ledger.text, p.verified(), "hardware")).toBe("hardware");
  });

  it("a start that is no level is the strictest one: nothing is lowered by it", () => {
    const p = project();
    p.ledger.sign(p.soft, [itemOf(POLICY, hashOf("a"), [], { parts: part("none") })]);
    expect(approvedSigningLevelOf(p.ledger.text, p.verified(), "" as SigningMode)).toBe("hardware");
  });

  it("a declared lower start lets a first approval of that level count", () => {
    const p = project();
    p.ledger.sign(p.soft, [itemOf(POLICY, hashOf("a"), [], { parts: part("none") })]);
    expect(approvedSigningLevelOf(p.ledger.text, p.verified(), "ssh-key")).toBe("none");
    expect(approvedSigningLevelOf(p.ledger.text, p.verified(), "none")).toBe("none");
  });

  it("a declared start is no fallback for a head that names no level", () => {
    const p = project();
    p.ledger.sign(p.soft, [itemOf(POLICY, hashOf("a"))]);
    expect(approvedSigningLevelOf(p.ledger.text, p.verified(), "none")).toBe("hardware");
  });
});

describe("a fork closed by a record that names both heads", () => {
  /** r0 by a hardware key; two branches; a merge by `soft` naming both: which of the two is stricter decides. */
  function merged(seed: number) {
    const p = project();
    p.ledger.sign(
      p.hw,
      [itemOf(POLICY, hashOf("a"), [], { parts: part("ssh-key") })],
      undefined,
      `base-${String(seed)}`,
    );
    const base = p.head();
    p.ledger.sign(
      p.soft,
      [itemOf(POLICY, hashOf("b"), [base], { parts: part("none") })],
      undefined,
      `weak-${String(seed)}`,
    );
    p.ledger.sign(
      p.hw,
      [itemOf(POLICY, hashOf("c"), [base], { parts: part("hardware") })],
      undefined,
      `strong-${String(seed)}`,
    );
    const heads = must(
      headsOf(verifyLedger(p.ledger.text, p.verified(), "none").records).get(POLICY),
    );
    const listed = heads.map((one) => one.entry.recordId).sort();
    const strongFirst =
      must(heads.find((one) => one.entry.parts?.tag === hashOf("c"))).entry.recordId === listed[0];
    p.ledger.sign(
      p.soft,
      [itemOf(POLICY, hashOf("d"), heads, { parts: part("none") })],
      undefined,
      `merge-${String(seed)}`,
    );
    return { level: approvedSigningLevelOf(p.ledger.text, p.verified()), strongFirst };
  }

  it("is held to the strictest level of the heads it closes, whichever way they are listed", () => {
    const orders = new Set<string>();
    for (let seed = 0; seed < 12; seed += 1) {
      const result = merged(seed);
      expect(result.level).toBe("hardware");
      orders.add(String(result.strongFirst));
    }
    // the ids are listed sorted: both orders must have been tried for the test to mean what it says
    expect([...orders].sort()).toEqual(["false", "true"]);
  });

  it("closed by a hardware key at the level named, it holds that level", () => {
    const p = project();
    p.ledger.sign(p.hw, [itemOf(POLICY, hashOf("a"), [], { parts: part("ssh-key") })]);
    const base = p.head();
    p.ledger.sign(p.soft, [itemOf(POLICY, hashOf("b"), [base], { parts: part("none") })]);
    p.ledger.sign(p.hw, [itemOf(POLICY, hashOf("c"), [base], { parts: part("ssh-key") })]);
    const heads = must(
      headsOf(verifyLedger(p.ledger.text, p.verified(), "none").records).get(POLICY),
    );
    p.ledger.sign(p.hw, [itemOf(POLICY, hashOf("d"), heads, { parts: part("ssh-key") })]);
    expect(approvedSigningLevelOf(p.ledger.text, p.verified())).toBe("ssh-key");
  });
});

describe("a retirement in the middle of the chain", () => {
  it("is the strictest level, whatever signature part it carries: a lowering cannot be smuggled in by it", () => {
    const p = project();
    p.ledger.sign(p.hw, [itemOf(POLICY, hashOf("a"), [], { parts: part("none") })]);
    p.ledger.sign(p.hw, [
      itemOf(POLICY, hashOf("a"), [p.head()], {
        changeKind: ChangeKind.Retire,
        parts: part("none"),
      }),
    ]);
    // approved again after the retirement, by a software key: it must meet what the retirement required
    p.ledger.sign(p.soft, [itemOf(POLICY, hashOf("b"), [p.head()], { parts: part("none") })]);
    expect(approvedSigningLevelOf(p.ledger.text, p.verified())).toBe("hardware");
  });

  it("and a re-approval by a hardware key at a lower level then counts, from there", () => {
    const p = project();
    p.ledger.sign(p.hw, [itemOf(POLICY, hashOf("a"), [], { parts: part("none") })]);
    p.ledger.sign(p.hw, [
      itemOf(POLICY, hashOf("a"), [p.head()], {
        changeKind: ChangeKind.Retire,
        parts: part("none"),
      }),
    ]);
    p.ledger.sign(p.hw, [itemOf(POLICY, hashOf("b"), [p.head()], { parts: part("ssh-key") })]);
    expect(approvedSigningLevelOf(p.ledger.text, p.verified())).toBe("ssh-key");
  });
});

describe("a record that failed verification does not count", () => {
  it("a policy approval signed by a key the registry does not hold leaves the policy unapproved", () => {
    const p = project();
    p.ledger.sign(hardwareSigner("stranger"), [
      itemOf(POLICY, hashOf("a"), [], { parts: part("none") }),
    ]);
    expect(approvedSigningLevelOf(p.ledger.text, p.verified())).toBeUndefined();
  });

  it("the records of other items are no part of the policy", () => {
    const p = project();
    p.ledger.sign(p.hw, [itemOf("case:s/a", hashOf("a"), [], { parts: part("none") })]);
    expect(approvedSigningLevelOf(p.ledger.text, p.verified())).toBeUndefined();
  });
});
