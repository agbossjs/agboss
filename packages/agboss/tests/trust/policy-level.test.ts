/** #1467 / #1466 decision 11 — the approved signature level is walked down the policy chain, never read leniently. */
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
  const head = () =>
    must(headsOf(verifyLedger(ledger.text, verified(), "none").records).get(POLICY)?.[0]);
  const levelOf = () => approvedSigningLevelOf(ledger.text, verified());
  const sign = (
    by: typeof hw,
    surface: string,
    level: SigningMode | undefined,
    previous: ReturnType<typeof head>[] = [],
    extra: Parameters<typeof itemOf>[3] = {},
  ) =>
    ledger.sign(by, [
      itemOf(POLICY, hashOf(surface), previous, {
        ...(level === undefined ? {} : { parts: part(level) }),
        ...extra,
      }),
    ]);
  return { hw, soft, ledger, head, levelOf, sign };
}

describe("approvedSigningLevelOf", () => {
  it("is nothing while the policy was never approved", () => {
    expect(project().levelOf()).toBeUndefined();
  });

  it("reads the level a hardware approval recorded", () => {
    const p = project();
    p.sign(p.hw, "a", "ssh-key");
    expect(p.levelOf()).toBe("ssh-key");
  });

  it("a first approval signed by a software key does not lower anything: hardware is required from the start", () => {
    const p = project();
    p.sign(p.soft, "a", "none");
    expect(p.levelOf()).toBe("hardware");
  });

  it("an approval of a weaker policy signed at that weaker level cannot lower the level", () => {
    const p = project();
    p.sign(p.hw, "a", "hardware");
    p.sign(p.soft, "b", "none", [p.head()]);
    expect(p.levelOf()).toBe("hardware");
  });

  it("a lowering signed at the level the previous approval required does count", () => {
    const p = project();
    p.sign(p.hw, "a", "ssh-key");
    p.sign(p.soft, "b", "none", [p.head()]);
    expect(p.levelOf()).toBe("none");
  });

  it("the weakest signature after a raise does not count: each approval meets the one before it", () => {
    const p = project();
    p.sign(p.hw, "a", "ssh-key");
    p.sign(p.soft, "b", "none", [p.head()]);
    p.sign(p.soft, "c", "hardware", [p.head()]);
    p.sign(p.soft, "d", "none", [p.head()]);
    expect(p.levelOf()).toBe("hardware");
  });

  it("a fork of the policy is the strictest level", () => {
    const p = project();
    p.sign(p.hw, "a", "none");
    const base = p.head();
    p.sign(p.hw, "b", "none", [base]);
    p.sign(p.hw, "c", "none", [base]);
    expect(p.levelOf()).toBe("hardware");
  });

  it("a retired policy is the strictest level", () => {
    const p = project();
    p.sign(p.hw, "a", "none");
    p.sign(p.hw, "a", undefined, [p.head()], { changeKind: ChangeKind.Retire });
    expect(p.levelOf()).toBe("hardware");
  });

  it("a policy retired as an invariant is the strictest level too", () => {
    const p = project();
    p.sign(p.hw, "a", "none");
    p.sign(p.hw, "a", undefined, [p.head()], { changeKind: ChangeKind.InvariantRetire });
    expect(p.levelOf()).toBe("hardware");
  });

  it("a head with no signature part is the strictest level, never the declared one", () => {
    const p = project();
    p.sign(p.hw, "a", "none");
    p.sign(p.hw, "b", undefined, [p.head()]);
    expect(p.levelOf()).toBe("hardware");
  });

  it("another item's record that names the policy head as its predecessor does not hide the head", () => {
    const p = project();
    p.sign(p.hw, "a", "hardware");
    p.ledger.sign(p.hw, [itemOf("case:desk/x", hashOf("c"), [p.head()])]);
    expect(p.levelOf()).toBe("hardware");
  });

  it("a policy record that names another item's record as its predecessor is not a clean head", () => {
    const p = project();
    p.ledger.sign(p.hw, [itemOf("case:desk/x", hashOf("c"))]);
    const foreign = must(
      [
        ...verifyLedger(
          p.ledger.text,
          verifyRegistry(
            p.ledger.registry.text,
            { genesisHash: p.ledger.registry.genesisHash },
            "ssh-key",
          ),
          "none",
        ).records.values(),
      ][0],
    );
    p.sign(p.hw, "a", "none", [foreign]);
    expect(p.levelOf()).toBe("hardware");
  });
});
