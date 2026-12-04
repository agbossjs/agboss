import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CliError } from "../../src/cli/errors.js";
import { isTrigger, readGatesPolicy, TRIGGERS } from "../../src/cli/gates-policy.js";

/** A project root holding `gates.yaml` with the given text. */
function projectWith(yaml: string): string {
  const root = mkdtempSync(join(tmpdir(), "agboss-gates-policy-"));
  writeFileSync(join(root, "gates.yaml"), yaml);
  return root;
}

/** Every line #726 and #1453 name, in one file. */
const EVERYTHING = `
language: { warnings: error }
compatibility: { warnings: error, against: [snapshots/, ../neighbour/describe.json] }
tests: { required: true, command: "npm test" }
build: { command: "npm run build", outputDirectory: dist }
eval: { judgeGateTtl: 24h, replayCacheTtl: 7d }
cassettes: { maxAge: 30d }
skills: warn
signing: { mode: hardware }
models:
  allowUnpinnedAliases:
    - { model: local/llama, reason: a local server has no version }
supplyChain:
  allowUnverifiedPackages:
    - { packageName: "@agboss/legacy", reason: not yet published with provenance }
gates:
  pull-request:
    tests: required
    eval: { mode: fast-gate, suites: affected, maxSpend: 2 USD, maxTokens: 400000 }
  protected:
    tests: required
    eval: { mode: stability, judgeGateTtl: 0, replayCacheTtl: 0 }
    attest: [staging]
  release:
    tests: required
    eval: { mode: stability, holdout: true, judgeGateTtl: 0, replayCache: false }
    attest: [prod]
  schedule:
    eval: { suites: [desk-eval-suite], every: 6h, judgeGateTtl: 0, replayCache: false, maxSpend: 1 USD, maxTokens: 200000 }
`;

/** The policy's failure: what the project gate reports for a file it cannot hold. */
function failureOf(yaml: string): CliError {
  try {
    readGatesPolicy(projectWith(yaml));
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("the policy was accepted");
}

describe("#1464: gates.yaml, the project gate's policy", () => {
  it("a project with no gates.yaml is ungated", () => {
    expect(readGatesPolicy(mkdtempSync(join(tmpdir(), "agboss-gates-none-")))).toBeUndefined();
  });

  it("holds every line #726 and #1453 name: project-wide lines, signed overrides and four gates", () => {
    const policy = readGatesPolicy(projectWith(EVERYTHING));

    expect(policy).toMatchObject({
      language: { warnings: "error" },
      gates: {
        protected: { attest: ["staging"] },
        schedule: { eval: { suites: ["desk-eval-suite"] } },
        "pull-request": { eval: { maxTokens: 400_000 } },
      },
    });
  });

  it("an empty file is an empty policy", () => {
    expect(readGatesPolicy(projectWith(""))).toEqual({});
  });

  it("fails closed: an unknown line, a wrong value and a file that is no map are gates.invalid, exit 7", () => {
    for (const yaml of [
      "langauge: { warnings: error }",
      "language: { warnings: sometimes }",
      "gates:\n  nightly: {}",
      "gates:\n  release:\n    eval: { maxSpend: lots }",
      "- a\n- b",
      "skills: maybe",
      "tests: { command: '' }",
    ]) {
      const error = failureOf(yaml);

      expect(error.code, yaml).toBe("gates.invalid");
      expect(error.kind, yaml).toBe("gate");
    }
  });

  it("names where in the file, never the value", () => {
    const error = failureOf("language: { warnings: hunter2 }");

    expect(error.message).toContain("language.warnings");
    expect(error.message).not.toContain("hunter2");
  });

  it("a file that is no YAML is gates.invalid", () => {
    expect(failureOf("language: [unclosed").code).toBe("gates.invalid");
  });

  it("names the four triggers", () => {
    expect(TRIGGERS).toEqual(["pull-request", "protected", "release", "schedule"]);
    expect(isTrigger("release")).toBe(true);
    expect(isTrigger("nightly")).toBe(false);
  });
});
