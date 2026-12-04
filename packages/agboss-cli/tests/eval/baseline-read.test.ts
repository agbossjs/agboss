/**
 * #864: a compact baseline read back — its section for the tier of the run, as the run it measured —
 * and refused, naming where, when a field is not what a baseline holds.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EvalTier } from "@agboss/core/eval";
import type { CommandContext } from "../../src/cli/context.js";
import { baselineTextOf } from "../../src/eval/baseline-compact.js";
import { readBaselineOrRun, sectionFor } from "../../src/eval/baseline-read.js";
import { baselineOf, caseOf, sectionOf } from "./baseline-fixtures.js";

const dir = mkdtempSync(join(tmpdir(), "agboss-baseline-read-"));

const contextOf = (): CommandContext => ({
  command: "eval run",
  values: {},
  positionals: [],
  json: false,
  io: { stdout: process.stdout, stderr: process.stderr, env: {}, cwd: dir },
  say: () => undefined,
  warn: () => undefined,
});

const write = (name: string, text: string): string => {
  writeFileSync(join(dir, name), text);
  return name;
};

const both = baselineOf({
  core: sectionOf([caseOf("a")]),
  full: sectionOf([
    caseOf("a"),
    caseOf("b", { tier: EvalTier.Full, cohorts: ["*", "region:eu"], isInvariant: true }),
  ]),
});

describe("#864: readBaselineOrRun", () => {
  it("a compact baseline is read as the run its section measured: its cases with tier, cohorts and metrics, no time", () => {
    const file = write("both.json", baselineTextOf(both));

    const { report, compact } = readBaselineOrRun(contextOf(), file, EvalTier.Full);

    expect(report.suite).toBe("desk-eval-suite");
    expect(report.cases.map((one) => [one.name, one.tier, one.cohorts, one.isInvariant])).toEqual([
      ["a", "core", ["*"], undefined],
      ["b", "full", ["*", "region:eu"], true],
    ]);
    expect(report.cases[0]?.metrics).toEqual({
      usd: 1,
      tokens: 100,
      latencyMs: 1000,
      retryRate: 0,
    });
    expect(report.startedAt.getTime()).toBe(0);
    expect(compact?.tier).toBe(EvalTier.Full);
    expect(compact?.section).toBe(compact?.raw.sections.full);
  });

  it("a core run is read against the core section", () => {
    const file = write("core.json", baselineTextOf(both));

    expect(
      readBaselineOrRun(contextOf(), file, EvalTier.Core).report.cases.map((one) => one.name),
    ).toEqual(["a"]);
  });

  it("with the section of the tier missing, the other one narrowed to the run's cases stands for it", () => {
    const onlyFull = baselineOf({ full: both.sections.full });
    const onlyCore = baselineOf({ core: both.sections.core });

    expect(sectionFor(onlyFull, EvalTier.Core)?.cases.map((one) => one.caseId)).toEqual(["a"]);
    expect(sectionFor(onlyCore, EvalTier.Full)?.cases.map((one) => one.caseId)).toEqual(["a"]);
    expect(sectionFor(baselineOf({}), EvalTier.Core)).toBeUndefined();
  });

  it("a baseline with no section, a newer version or a field that is not what it holds is eval.run-invalid, naming the field", () => {
    const text = baselineTextOf(both);
    const cases: readonly [string, string, RegExp][] = [
      ["empty.json", baselineTextOf(baselineOf({})), /with no section/u],
      ["newer.json", text.replace('"schemaVersion": 3', '"schemaVersion": 4'), /schemaVersion/u],
      [
        "tier.json",
        text.replace('"tier": "full"', '"tier": "nightly"'),
        /sections\.full\.cases\.1\.tier/u,
      ],
      ["passed.json", text.replace('"passed": 2', '"passed": "two"'), /passed/u],
    ];

    for (const [name, content, why] of cases) {
      write(name, content);
      expect(() => readBaselineOrRun(contextOf(), name, EvalTier.Full), name).toThrow(why);
    }
  });

  it("a file that is not JSON, or is none at all, is named", () => {
    write("text.json", "not json");

    expect(() => readBaselineOrRun(contextOf(), "text.json", EvalTier.Full)).toThrow("not JSON");
    expect(() => readBaselineOrRun(contextOf(), "absent.json", EvalTier.Full)).toThrow(
      "no run artifact at absent.json",
    );
  });
});
