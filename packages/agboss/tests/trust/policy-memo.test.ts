/** #1467 — the policy walk does its work once: a ledger is verified once per level, and a record is walked once, however many chains meet in it. */
import { describe, expect, it, vi } from "vitest";
import { canonicalDigest } from "../../src/trust/canonical.js";
import type { SigningMode } from "../../src/trust/ledger.js";
import { headsOf } from "../../src/trust/ledger-state.js";
import * as verifyModule from "../../src/trust/ledger-verify.js";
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
const hashOf = (n: number): string => n.toString(16).padStart(64, "0");
const part = (level: SigningMode) => ({ signature: canonicalDigest(level) });

describe("the policy walk is done once", () => {
  it("verifies the ledger once for the lenient read and once for each level a record is held to", async () => {
    const calls = vi.spyOn(verifyModule, "verifyLedger");
    const hw = hardwareSigner("alice");
    const root = softwareSigner("root");
    const registry = new TestRegistry(root);
    registry.add(root, hw);
    const ledger = new TestLedger(registry);
    const verified = verifyRegistry(
      registry.text,
      { genesisHash: registry.genesisHash },
      "ssh-key",
    );
    const head = () =>
      must(
        headsOf(verifyModule.verifyLedger(ledger.text, verified, "none").records).get(POLICY)?.[0],
      );
    ledger.sign(hw, [itemOf(POLICY, hashOf(1), [], { parts: part("ssh-key") })]);
    ledger.sign(hw, [itemOf(POLICY, hashOf(2), [head()], { parts: part("ssh-key") })]);
    ledger.sign(hw, [itemOf(POLICY, hashOf(3), [head()], { parts: part("ssh-key") })]);
    ledger.sign(hw, [itemOf(POLICY, hashOf(4), [head()], { parts: part("ssh-key") })]);
    calls.mockClear();
    expect(approvedSigningLevelOf(ledger.text, verified)).toBe("ssh-key");
    // the lenient read; the first record is held to hardware (the start), the others to ssh-key
    expect(calls).toHaveBeenCalledTimes(3);
    calls.mockRestore();
  });

  it("a chain of diamonds, each merge naming two branches that both stand on the one before, is walked in no time", () => {
    const hw = hardwareSigner("alice");
    const root = softwareSigner("root");
    const registry = new TestRegistry(root);
    registry.add(root, hw);
    const ledger = new TestLedger(registry);
    const verified = verifyRegistry(
      registry.text,
      { genesisHash: registry.genesisHash },
      "ssh-key",
    );
    const records = () => verifyModule.verifyLedger(ledger.text, verified, "none").records;
    const byHash = (n: number) =>
      must([...records().values()].find((one) => one.entry.parts?.tag === hashOf(n)));
    ledger.sign(hw, [itemOf(POLICY, hashOf(0), [], { parts: part("ssh-key") })]);
    let base = 0;
    let next = 1;
    for (let level = 0; level < 24; level += 1) {
      const [left, right, merge] = [next, next + 1, next + 2] as const;
      next += 3;
      ledger.sign(hw, [itemOf(POLICY, hashOf(left), [byHash(base)], { parts: part("ssh-key") })]);
      ledger.sign(hw, [itemOf(POLICY, hashOf(right), [byHash(base)], { parts: part("ssh-key") })]);
      ledger.sign(hw, [
        itemOf(POLICY, hashOf(merge), [byHash(left), byHash(right)], { parts: part("ssh-key") }),
      ]);
      base = merge;
    }
    expect(approvedSigningLevelOf(ledger.text, verified)).toBe("ssh-key");
  }, 60_000);
});
