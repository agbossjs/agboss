/** #1464 AC3: `agboss explain <code>` names the layer of any code; no code belongs to two layers. */
import { describe, expect, it } from "vitest";
import { EXIT_CODE_OF_LAYER, ruleLayerOf, type CodeLayer } from "../../src/cli/code-layers.js";
import { EXIT_CODES } from "../../src/cli/errors.js";
import { explanationsOf } from "../../src/cli/explain-catalog.js";
import { agboss, envelope } from "./agboss.js";

interface Listed {
  readonly code: string;
  readonly layer: CodeLayer;
  readonly exitCode?: number;
}

const listed = async (): Promise<readonly Listed[]> =>
  (envelope(await agboss(["explain", "--list", "--json"])).result as { codes: Listed[] }).codes;

describe("#1464 AC3: every code has one layer", () => {
  it("--list --json carries the layer and the exit code of every code, each code once", async () => {
    const codes = await listed();

    expect(codes.length).toBeGreaterThan(300);
    expect(new Set(codes.map(({ code }) => code)).size).toBe(codes.length);
    for (const { code, layer, exitCode } of codes) {
      expect(
        [
          "language",
          "compatibility",
          "project-gate",
          "runtime",
          "usage",
          "conflict",
          "quality",
          "eval-blocked",
          "outcome-unknown",
          "unverified",
          "internal",
        ],
        code,
      ).toContain(layer);
      expect(exitCode, code).toBe(EXIT_CODE_OF_LAYER[layer]);
    }
  });

  it("a rule says which command reports it and what the exit code is", async () => {
    const cases: readonly (readonly [string, CodeLayer, number | undefined])[] = [
      ["graph.dead-end", "language", 3],
      ["flow.path-too-deep", "language", 3],
      ["federation.incompatible-schema", "compatibility", 6],
      ["federation.version-not-bumped", "compatibility", 6],
      ["vcr.stale-cassette", "project-gate", 7],
      ["test.missing", "project-gate", 7],
      ["test.agent-needs-test-agent", "project-gate", 7],
      ["environment.missing-variable", "project-gate", 7],
      ["model.no-matching-endpoint", "project-gate", 7],
      ["model.unpinned-alias", "project-gate", 7],
      ["skills.local-edit", "project-gate", 7],
      ["retention.compaction-shorter-than-schedule", "project-gate", 7],
      ["skills.setting-invalid", "language", 3],
      ["limit.budget", "runtime", undefined],
    ];
    for (const [code, layer, exitCode] of cases) {
      const call = await agboss(["explain", code, "--json"]);
      const result = envelope(call).result as Listed;

      expect(call.code, code).toBe(0);
      expect(result.layer, code).toBe(layer);
      expect(result.exitCode, code).toBe(exitCode);
    }
    const text = await agboss(["explain", "federation.missing-target"]);
    expect(text.stdout).toContain("Layer: compatibility (a command that fails on it exits 6).");
    expect(text.stdout).toContain("`agboss check --against`");
  });

  it("the layers' codes are the exit-code table's", () => {
    expect(EXIT_CODE_OF_LAYER).toEqual({
      language: EXIT_CODES.language,
      compatibility: EXIT_CODES.compatibility,
      "project-gate": EXIT_CODES.gate,
      runtime: undefined,
      usage: EXIT_CODES.usage,
      conflict: EXIT_CODES.conflict,
      quality: EXIT_CODES.quality,
      "eval-blocked": EXIT_CODES["eval-blocked"],
      "outcome-unknown": EXIT_CODES["outcome-unknown"],
      unverified: EXIT_CODES.unverified,
      internal: EXIT_CODES.internal,
    });
  });

  it("no catalog rule is a runtime code, and no layer is left without a rule it reports", () => {
    const rules = [...explanationsOf().values()].filter((one) => one.kind === "rule");

    expect(rules.map((one) => one.layer)).not.toContain("runtime");
    // a catalog row of a code a command also ends with is that failure's layer (usage, …)
    expect(new Set(rules.map((one) => one.layer))).toContain("language");
    expect(new Set(rules.map((one) => one.layer))).toContain("compatibility");
    expect(new Set(rules.map((one) => one.layer))).toContain("project-gate");
    expect(ruleLayerOf("anything.new")).toBe("language");
  });
});
