/** Adversarial acceptance tests for #1466 / #1467 CLI side (not committed). Each `it` asserts the SECURE behaviour. */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalDigest, headsOf, verifyLedger } from "@agboss/core/internal";
import { readTrust } from "../src/eval/trust-store.js";
import { policySurfaceOf } from "../src/eval/project-policy.js";
import {
  TestLedger,
  TestRegistry,
  hardwareSigner,
  must,
  softwareSigner,
} from "../../agboss/tests/trust/support.js";

const ctx = (cwd: string, env: Record<string, string> = {}) =>
  ({ values: {}, io: { cwd, env: { XDG_CONFIG_HOME: join(cwd, ".cfg"), ...env } } }) as never;

describe("C1 lowering signing.mode by a policy record signed with a software approver key", () => {
  it("a hardware project stays hardware", () => {
    const root = mkdtempSync(join(tmpdir(), "acc-"));
    const alice = hardwareSigner("alice");
    const carol = softwareSigner("carol"); // a software approver in the registry; the agent can read it
    const registry = new TestRegistry(alice);
    registry.add(alice, carol);
    const ledger = new TestLedger(registry);
    // the approved policy says hardware
    ledger.sign(alice, [
      {
        itemId: "project-policy",
        itemKind: "project-policy",
        surfaceHash: "a".repeat(64),
        parts: { signature: canonicalDigest("hardware") },
        previous: [],
        changeKind: "structural" as never,
      },
    ]);
    writeFileSync(join(root, "signers.jsonl"), registry.text);
    writeFileSync(join(root, "gates.yaml"), "signing:\n  mode: none\n");
    mkdirSync(join(root, "eval"));
    writeFileSync(join(root, "eval", "approvals.jsonl"), ledger.text);
    const env = { AGBOSS_SIGNERS_ROOT: registry.genesisHash };
    const before = readTrust(ctx(root, env), root);
    expect(before.mode).toBe("hardware");
    // the agent signs a new project-policy head with carol's software key, parts.signature = "none"
    const heads = headsOf(must(before.ledger).records).get("project-policy") ?? [];
    // under hardware mode carol's batch is refused; under the lenient read it is the head
    const lenientHeads = [
      ...verifyLedger(ledger.text, must(before.registry), "none").records.values(),
    ];
    ledger.sign(carol, [
      {
        itemId: "project-policy",
        itemKind: "project-policy",
        surfaceHash: "b".repeat(64),
        parts: { signature: canonicalDigest("none") },
        previous: heads.length > 0 ? heads : lenientHeads,
        changeKind: "structural" as never,
      },
    ]);
    writeFileSync(join(root, "eval", "approvals.jsonl"), ledger.text);
    const after = readTrust(ctx(root, env), root);
    expect(after.mode).toBe("hardware");
  });
});

describe("C2 project policy surface covers what the gate runs", () => {
  const base = () => {
    const root = mkdtempSync(join(tmpdir(), "acc-"));
    writeFileSync(join(root, "gates.yaml"), "tests:\n  command: npm run test:ci\n");
    return root;
  };
  it("gutting the script tests.command names changes the surface", () => {
    const root = base();
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ scripts: { "test:ci": "vitest run" } }),
    );
    const one = policySurfaceOf(root, {}).hash;
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { "test:ci": "true" } }));
    expect(policySurfaceOf(root, {}).hash).not.toBe(one);
  });
  it("gutting a script called through `yarn x` shorthand changes the surface", () => {
    const root = base();
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ scripts: { test: "yarn unit", unit: "vitest run" } }),
    );
    const one = policySurfaceOf(root, {}).hash;
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ scripts: { test: "yarn unit", unit: "true" } }),
    );
    expect(policySurfaceOf(root, {}).hash).not.toBe(one);
  });
  it("a vitest setupFile that neuters expect changes the surface", () => {
    const root = base();
    writeFileSync(
      join(root, "vitest.config.ts"),
      "export default { test: { setupFiles: ['./setup.ts'] } }",
    );
    writeFileSync(join(root, "setup.ts"), "");
    const one = policySurfaceOf(root, {}).hash;
    writeFileSync(join(root, "setup.ts"), "globalThis.expect = () => ({ toBe() {} });");
    expect(policySurfaceOf(root, {}).hash).not.toBe(one);
  });
  it("an absent signing.mode is recorded as the effective level (hardware), not 'none'", () => {
    const root = base();
    const parts = policySurfaceOf(root, {}).parts;
    expect(parts.signature).toBe(canonicalDigest("hardware"));
  });
});

describe("C3 pin", () => {
  it("a malformed AGBOSS_SIGNERS_MINIMUM_SEQUENCE fails closed", () => {
    const root = mkdtempSync(join(tmpdir(), "acc-"));
    const alice = hardwareSigner("alice");
    const registry = new TestRegistry(alice);
    writeFileSync(join(root, "signers.jsonl"), registry.text);
    const t = readTrust(
      ctx(root, {
        AGBOSS_SIGNERS_ROOT: registry.genesisHash,
        AGBOSS_SIGNERS_MINIMUM_SEQUENCE: "5x",
      }),
      root,
    );
    expect(must(t.registry).findings.some((f) => f.severity === "error")).toBe(true);
  });
});
