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

describe("#1468: the holdout lines of gates.yaml", () => {
  it("takes the project's budget and threshold, and holdout: true on the release and schedule gates", () => {
    const policy = readGatesPolicy(
      projectWith(`
eval: { holdoutBudget: 5, holdoutMaxGap: 0.2 }
gates:
  protected: { eval: { holdoutMaxAge: 30d } }
  release: { eval: { holdout: true } }
  schedule: { eval: { holdout: true, every: 24h } }
`),
    );
    expect(policy).toMatchObject({
      eval: { holdoutBudget: 5, holdoutMaxGap: 0.2 },
      gates: {
        protected: { eval: { holdoutMaxAge: "30d" } },
        release: { eval: { holdout: true } },
        schedule: { eval: { holdout: true } },
      },
    });
  });

  it.each(["pull-request", "protected"])(
    "refuses holdout: true on the %s gate as gates.invalid, exit 7, naming where and never more",
    (trigger) => {
      const error = failureOf(`gates:\n  ${trigger}:\n    eval: { holdout: true }\n`);
      expect([error.code, error.kind]).toEqual(["gates.invalid", "gate"]);
      expect(error.message).toBe(
        `gates.yaml is not a gate policy — gates.${trigger}.eval.holdout: the holdout runs only on the release and schedule gates`,
      );
    },
  );

  it("leaves holdout: false, and no holdout line, on every gate", () => {
    const policy = readGatesPolicy(
      projectWith(
        "gates:\n  pull-request: { eval: { holdout: false } }\n  protected: { eval: { mode: stability } }\n",
      ),
    );
    expect(policy?.gates?.["pull-request"]?.eval?.holdout).toBe(false);
  });

  it.each([
    "eval: { holdoutBudget: 0 }",
    "eval: { holdoutBudget: 1.5 }",
    "eval: { holdoutBudget: ten }",
    "eval: { holdoutMaxGap: 1.1 }",
    "eval: { holdoutMaxGap: -0.1 }",
    "eval: { holdoutMaxGap: low }",
  ])("refuses %s", (line) => {
    expect(failureOf(line).code).toBe("gates.invalid");
  });

  it("takes the smallest and the largest legal values", () => {
    const policy = readGatesPolicy(projectWith("eval: { holdoutBudget: 1, holdoutMaxGap: 0 }"));
    expect(policy?.eval).toEqual({ holdoutBudget: 1, holdoutMaxGap: 0 });
    expect(readGatesPolicy(projectWith("eval: { holdoutMaxGap: 1 }"))?.eval?.holdoutMaxGap).toBe(1);
  });

  it("keeps the budget and the threshold off a single gate: they are the project's", () => {
    expect(failureOf("gates:\n  release:\n    eval: { holdoutBudget: 3 }\n").code).toBe(
      "gates.invalid",
    );
    expect(failureOf("gates:\n  release:\n    eval: { holdoutMaxGap: 0.1 }\n").code).toBe(
      "gates.invalid",
    );
  });
});
