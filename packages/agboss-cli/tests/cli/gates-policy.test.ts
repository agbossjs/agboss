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
      // an exemption names what it lets through and why (#1461)
      "models: { allowUnpinnedAliases: [{ model: local/llama }] }",
      "models: { allowUnpinnedAliases: [{ model: local/llama, reason: '' }] }",
      "models: { allowUnpinnedAliases: [{ model: '', reason: local }] }",
      "models: { allowUnpinnedAliases: [{ model: local/llama, reason: '  ' }] }",
      "models: { allowUnpinnedAliases: [{ model: '  ', reason: local }] }",
      "supplyChain: { allowUnverifiedPackages: [{ packageName: '@agboss/core', reason: ' ' }] }",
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

  it("names the five triggers", () => {
    expect(TRIGGERS).toEqual(["pull-request", "protected", "release", "schedule", "model-switch"]);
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

  it("refuses holdoutMaxAge on the pull-request gate as gates.invalid, exit 7, naming where and never more (decision 137)", () => {
    const error = failureOf("gates:\n  pull-request:\n    eval: { holdoutMaxAge: 30d }\n");
    expect([error.code, error.kind]).toEqual(["gates.invalid", "gate"]);
    expect(error.message).toBe(
      "gates.yaml is not a gate policy — gates.pull-request.eval.holdoutMaxAge: the hidden run's age is checked only on the protected gate",
    );
    for (const trigger of ["protected", "release", "schedule"])
      expect(
        readGatesPolicy(projectWith(`gates:\n  ${trigger}:\n    eval: { holdoutMaxAge: 30d }\n`)),
      ).toBeDefined();
  });

  it("takes the project's token limit, a whole number from 1, for every stage that names none (decision 137)", () => {
    expect(readGatesPolicy(projectWith("eval: { maxTokens: 500000 }"))?.eval).toEqual({
      maxTokens: 500000,
    });
    for (const bad of ["0", "1.5", "many"])
      expect(failureOf(`eval: { maxTokens: ${bad} }`).code).toBe("gates.invalid");
  });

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

describe("the words and the shapes of a refused gates.yaml (mutation shard trust-policy)", () => {
  const refused = (yaml: string): string => failureOf(yaml).message;
  const accepted = (yaml: string) => readGatesPolicy(projectWith(yaml));

  it("says where an unknown line is, naming it: one line singular, several plural, the whole refusal joined by '; '", () => {
    expect(refused("langauge: {}")).toBe(
      "gates.yaml is not a gate policy — the file: unknown line langauge",
    );
    expect(refused("one: 1\ntwo: 2")).toBe(
      "gates.yaml is not a gate policy — the file: unknown lines one, two",
    );
    expect(refused("gates:\n  release: { eval: { maxTokens: 1, nope: 1 } }")).toBe(
      "gates.yaml is not a gate policy — gates.release.eval: unknown line nope",
    );
    const both = refused("one: 1\nlanguage: { warnings: sometimes }");
    expect(both).toContain("; ");
    expect(both).toContain("the file: unknown line one");
    expect(both).toContain("language.warnings: ");
  });

  it("names the file as the place of a file that is no map, and says a file that is no YAML is no YAML", () => {
    expect(refused("- a\n- b")).toMatch(/^gates\.yaml is not a gate policy — the file: .+/u);
    expect(refused("language: [unclosed")).toBe("gates.yaml is not valid YAML");
  });

  it("takes a duration only whole: digits and a unit, nothing before and nothing after", () => {
    for (const good of ["0", "5ms", "30s", "15m", "24h", "7d", "100d"])
      expect(accepted(`cassettes: { maxAge: ${good} }`)?.cassettes?.maxAge).toBe(
        good === "0" ? 0 : good,
      );
    for (const bad of ['"1d x"', '"x 1d"', '"d"', '"1 d"', '"1w"', "1", "true"])
      expect(failureOf(`cassettes: { maxAge: ${bad} }`).code, bad).toBe("gates.invalid");
  });

  it("takes a spend only whole: digits, an optional fraction of digits, a space and USD", () => {
    const spendOf = (text: string) =>
      accepted(`gates:\n  release:\n    eval: { maxSpend: "${text}" }`)?.gates?.release?.eval
        ?.maxSpend;
    for (const good of ["2 USD", "10 USD", "1.5 USD", "0.25 USD", "12.375 USD"])
      expect(spendOf(good)).toBe(good);
    for (const bad of [
      "x2 USD",
      "2 USDx",
      "2USD",
      "2. USD",
      ".5 USD",
      "1.x USD",
      "a.5 USD",
      "2 EUR",
    ])
      expect(() => spendOf(bad), bad).toThrow(CliError);
  });

  it("takes a drift floor of 5 or more samples, and no fewer", () => {
    const floorOf = (count: number) =>
      accepted(`gates:\n  schedule:\n    eval: { driftMinSamples: ${String(count)} }`)?.gates
        ?.schedule?.eval?.driftMinSamples;
    expect([5, 6, 40].map(floorOf)).toEqual([5, 6, 40]);
    expect(() => floorOf(4)).toThrow(CliError);
  });

  it("takes the project's lines of the eval, the blind-node gate among them, and no other line of a stage", () => {
    expect(
      accepted("eval: { noBlindNodes: true, judgeGateTtl: 0, replayCacheTtl: 1h, maxTokens: 5 }")
        ?.eval,
    ).toEqual({ noBlindNodes: true, judgeGateTtl: 0, replayCacheTtl: "1h", maxTokens: 5 });
    for (const line of ["mode: stability", "suites: affected", "holdout: true", "maxSpend: 1 USD"])
      expect(failureOf(`eval: { ${line} }`).code, line).toBe("gates.invalid");
  });

  it("takes each value of a closed line, and nothing else: warnings, skills, signing mode", () => {
    for (const warn of ["warn", "error"])
      expect(accepted(`language: { warnings: ${warn} }`)?.language?.warnings).toBe(warn);
    for (const skills of ["warn", "error", "off"])
      expect(accepted(`skills: ${skills}`)?.skills).toBe(skills);
    for (const mode of ["hardware", "ssh-key", "none"])
      expect(accepted(`signing: { mode: ${mode} }`)?.signing?.mode).toBe(mode);
    for (const yaml of ["language: { warnings: off }", "skills: on", "signing: { mode: pgp }"])
      expect(failureOf(yaml).code, yaml).toBe("gates.invalid");
  });

  it("takes the project-policy's paths as non-empty texts of any length", () => {
    expect(
      accepted("policy: { exclude: [ab, a/b/c.ts], include: [tests/setup.ts] }")?.policy,
    ).toEqual({ exclude: ["ab", "a/b/c.ts"], include: ["tests/setup.ts"] });
    for (const yaml of ["policy: { exclude: [''] }", "policy: { include: [''] }"])
      expect(failureOf(yaml).code, yaml).toBe("gates.invalid");
  });

  it("takes a package of the framework only whole, and an expiry only as a date", () => {
    const line = (name: string, extra = "") =>
      `supplyChain:\n  allowUnverifiedPackages:\n    - { packageName: "${name}", reason: mirror${extra} }\n`;
    expect(
      accepted(line("@agboss/core"))?.supplyChain?.allowUnverifiedPackages?.[0]?.packageName,
    ).toBe("@agboss/core");
    expect(accepted(line("@agboss/a.b_c-1"))?.supplyChain).toBeDefined();
    for (const bad of ["x@agboss/core", "@agboss/core!", "@agboss/", "@agboss/-a", "@other/core"])
      expect(failureOf(line(bad)).code, bad).toBe("gates.invalid");
    expect(accepted(line("@agboss/core", ", expiresAt: 2027-01-01"))).toBeDefined();
    expect(refused(line("@agboss/core", ", expiresAt: tomorrow"))).toBe(
      "gates.yaml is not a gate policy — supplyChain.allowUnverifiedPackages.0.expiresAt: a date and time",
    );
  });
});
