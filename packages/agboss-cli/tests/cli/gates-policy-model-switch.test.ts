/** #726: the lines `gates.yaml` gains — the model-switch gate, the period limit and its store, notify — as the policy reads them. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CliError } from "../../src/cli/errors.js";
import { readGatesPolicy } from "../../src/cli/gates-policy.js";

const read = (yaml: string) => {
  const root = mkdtempSync(join(tmpdir(), "agboss-gates-switch-"));
  writeFileSync(join(root, "gates.yaml"), yaml);
  return readGatesPolicy(root);
};

function refusal(yaml: string): string {
  try {
    read(yaml);
  } catch (error) {
    if (error instanceof CliError && error.code === "gates.invalid") return error.message;
    throw error;
  }
  throw new Error("the policy was accepted");
}

const SWITCH = (lines: string): string => `gates:\n  model-switch:\n${lines}`;

describe("#726: the model-switch gate in gates.yaml", () => {
  it("reads its eval with maxCostIncreasePct, its shadow verdict and the lines every gate has", () => {
    const policy = read(
      `spendStore: { kind: s3, bucket: acme-spend, prefix: team/spend }
eval: { maxSpendPerPeriod: { maxSpend: 50 USD, window: calendar-month } }
gates:
  model-switch:
    tests: required
    eval: { mode: stability, suites: [a-eval-suite], maxSpend: 5 USD, maxTokens: 9, maxCostIncreasePct: 20 }
    shadow: { maxNewErrorRate: 0.02, minReplayed: 5 }
    notify: { channel: slack }
    maxSpendPerPeriod: { maxTokens: 100, window: 7d }
`,
    );

    expect(policy?.gates?.["model-switch"]).toEqual({
      tests: "required",
      eval: {
        mode: "stability",
        suites: ["a-eval-suite"],
        maxSpend: "5 USD",
        maxTokens: 9,
        maxCostIncreasePct: 20,
      },
      shadow: { maxNewErrorRate: 0.02, minReplayed: 5 },
      notify: { channel: "slack" },
      maxSpendPerPeriod: { maxTokens: 100, window: "7d" },
    });
    expect(policy?.spendStore).toEqual({ kind: "s3", bucket: "acme-spend", prefix: "team/spend" });
    expect(policy?.eval?.maxSpendPerPeriod).toEqual({
      maxSpend: "50 USD",
      window: "calendar-month",
    });
  });

  it("an eval alone or a shadow verdict alone is a gate; neither is not", () => {
    expect(read(SWITCH("    eval: { maxTokens: 1 }\n"))?.gates?.["model-switch"]).toEqual({
      eval: { maxTokens: 1 },
    });
    expect(
      read(SWITCH("    shadow: { maxRouteChangedRate: 1 }\n"))?.gates?.["model-switch"],
    ).toEqual({
      shadow: { maxRouteChangedRate: 1 },
    });
    expect(refusal(SWITCH("    tests: required\n"))).toBe(
      "gates.yaml is not a gate policy — gates.model-switch: a model-switch gate names eval, shadow or both: a gate that compares nothing is no gate",
    );
  });

  it("a cost increase below 0 is refused, an unknown line of its eval too", () => {
    expect(refusal(SWITCH("    eval: { maxTokens: 1, maxCostIncreasePct: -1 }\n"))).toContain(
      "gates.model-switch.eval.maxCostIncreasePct",
    );
    expect(refusal(SWITCH("    eval: { maxTokens: 1, maxCostDecrease: 1 }\n"))).toContain(
      "gates.model-switch.eval: unknown line maxCostDecrease",
    );
    expect(
      refusal("gates:\n  pull-request:\n    eval: { maxTokens: 1, maxCostIncreasePct: 5 }\n"),
    ).toContain("gates.pull-request.eval: unknown line maxCostIncreasePct");
    expect(refusal("gates:\n  pull-request:\n    shadow: { maxNewErrorRate: 0 }\n")).toContain(
      "gates.pull-request: unknown line shadow",
    );
  });
});
