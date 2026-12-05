/**
 * #1464, #864: `gate run` around the eval stage — the stages `--pr` leaves to the pull request's own checkout, the line a passed run
 * says, what a failed eval stage does not claim, and the stage that is still pending.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deferredStagesOf } from "../../src/cli/gate-run-data.js";
import { readGatesPolicy, type GatesPolicy } from "../../src/cli/gates-policy.js";
import { agboss, envelope, type AgbossCall } from "./agboss.js";

const APPLICATION = new URL("../fixtures/cli/gate-eval/gate-eval.application.ts", import.meta.url)
  .pathname;

const policyOf = (yaml: string): GatesPolicy => {
  const root = mkdtempSync(join(tmpdir(), "agboss-gate-eval-run-"));
  writeFileSync(join(root, "gates.yaml"), yaml);
  const policy = readGatesPolicy(root);
  if (policy === undefined) throw new Error("no policy");
  return policy;
};

const gate = (yaml: string, trigger = "pull-request"): Promise<AgbossCall> => {
  const cwd = mkdtempSync(join(tmpdir(), "agboss-gate-eval-run-cwd-"));
  writeFileSync(join(cwd, "gates.yaml"), yaml);
  return agboss(["gate", "run", trigger, "--application", APPLICATION, "--json"], cwd);
};

describe("the stages --pr leaves to the pull request's own checkout", () => {
  const POLICY = `compatibility: { against: [x] }
tests: { command: "true" }
build: { command: "true", outputDirectory: dist }
gates:
  pull-request: { eval: { maxTokens: 1000 } }
  protected: { eval: { maxTokens: 1000 } }
  schedule: {}
`;

  it("are the language first, then what the policy declares, in the order the gate runs them", () => {
    expect(deferredStagesOf(policyOf(POLICY), "pull-request")).toEqual([
      "language",
      "compatibility",
      "tests",
      "eval",
      "build",
      "attest",
    ]);
    expect(deferredStagesOf(policyOf(POLICY), "protected")).toEqual([
      "language",
      "compatibility",
      "tests",
      "supply-chain",
      "eval",
      "build",
      "attest",
    ]);
  });

  it("are the language alone for a policy that declares nothing else, and have no eval where the trigger asks none", () => {
    expect(deferredStagesOf(policyOf("gates:\n  schedule: {}\n"), "schedule")).toEqual([
      "language",
    ]);
    expect(deferredStagesOf(policyOf("gates:\n  pull-request: {}\n"), "pull-request")).toEqual([
      "language",
    ]);
    expect(deferredStagesOf(policyOf(POLICY), "schedule")).toEqual([
      "language",
      "compatibility",
      "tests",
      "build",
      "attest",
    ]);
  });
});

describe("a run that passed and one that stopped at the eval stage", () => {
  it("says every stage it ran, in order, with the checks of the gate", async () => {
    const call = await gate(
      'tests: { command: "node -e 0" }\ngates:\n  pull-request:\n    eval: { maxTokens: 1000000 }\n',
    );

    expect(call.code, call.stderr).toBe(0);
    expect(call.stderr).toContain(
      "ok: gate run pull-request — language, environment, tests, eval\n",
    );
  });

  it("says no tests where the policy has none", async () => {
    const call = await gate("gates:\n  pull-request:\n    eval: { maxTokens: 1000000 }\n");

    expect(call.stderr).toContain("ok: gate run pull-request — language, environment, eval\n");
  });

  it("a failed eval stage claims nothing it did not do: no promotion, and no ok line", async () => {
    const call = await gate("gates:\n  pull-request:\n    eval: { maxTokens: 1 }\n");

    expect(call.code).toBe(8);
    expect(envelope(call).result).not.toHaveProperty("promoted");
    expect(call.stderr).not.toContain("ok: gate run");
  });

  it("an attestation with no build to sign is named as pending, never silently passed", async () => {
    const call = await gate(
      "gates:\n  pull-request:\n    attest: [prod]\n    eval: { maxTokens: 1000000 }\n",
    );

    expect((envelope(call).result as { pending: string[] }).pending).toEqual(["attest"]);
    expect(envelope(call).warnings).toContain(
      "[gate.stage-pending] attest is not run by this version",
    );
  });
});
