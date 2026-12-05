/**
 * #396, #864, #1467: a baseline file read back as the run it measured — which section, what of the run it keeps, what
 * it leaves out — and every way a file can fail to be one.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EvalStopReason, EvalTier } from "@agboss/core/eval";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import { isCompactBaseline, readBaselineOrRun, sectionFor } from "../../src/eval/baseline-read.js";
import { baselineOf, caseOf, metricsOf, sectionOf } from "./baseline-fixtures.js";
import { ComponentKind } from "@agboss/core";

const dir = mkdtempSync(join(tmpdir(), "agboss-baseline-read-"));
const context = asFixture<CommandContext>({ values: {}, io: { cwd: dir } });
const put = (name: string, value: unknown): string => {
  writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
  return name;
};
const read = (name: string, tier: EvalTier = EvalTier.Core) =>
  readBaselineOrRun(context, name, tier);

describe("isCompactBaseline", () => {
  it("is true for an object with the baseline's marker only", () => {
    const baseline = baselineOf({});

    expect(isCompactBaseline(baseline)).toBe(true);
    expect(isCompactBaseline({ ...baseline, kind: "agboss.eval-run" })).toBe(false);
    expect(isCompactBaseline([baseline])).toBe(false);
    expect(isCompactBaseline(null)).toBe(false);
    expect(isCompactBaseline("agboss.eval-baseline")).toBe(false);
  });
});

describe("sectionFor", () => {
  const core = sectionOf([caseOf("c")]);
  const full = sectionOf([caseOf("c"), caseOf("f", { tier: EvalTier.Full })]);

  it("is the tier's own section, whole", () => {
    expect(sectionFor(baselineOf({ core, full }), EvalTier.Core)).toEqual({
      section: core,
      cases: core.cases,
    });
    expect(sectionFor(baselineOf({ core, full }), EvalTier.Full)).toEqual({
      section: full,
      cases: full.cases,
    });
  });

  it("is the full section narrowed to the core cases for a core run with no core section", () => {
    const found = sectionFor(baselineOf({ full }), EvalTier.Core);

    expect(found?.section).toBe(full);
    expect(found?.cases.map((one) => one.caseId)).toEqual(["c"]);
  });

  it("is the core section for a full run with no full section, and none where neither fits", () => {
    expect(sectionFor(baselineOf({ core }), EvalTier.Full)).toEqual({
      section: core,
      cases: core.cases,
    });
    expect(sectionFor(baselineOf({}), EvalTier.Core)).toBeUndefined();
    expect(sectionFor(baselineOf({}), EvalTier.Full)).toBeUndefined();
  });
});

describe("readBaselineOrRun", () => {
  it("reads a compact baseline as the run it measured: its ids, its section's header, its cases, and no time", () => {
    const section = sectionOf(
      [
        caseOf("a", {
          stopReason: EvalStopReason.BudgetExceeded,
          isInvariant: true,
          flaky: true,
          metrics: metricsOf({ usd: 3 }),
        }),
        caseOf("b", { isInvariant: false, metrics: undefined }),
      ],
      {
        profile: "ci",
        models: [
          asFixture({ component: "a", kind: ComponentKind.Agent, model: "m", provider: "p" }),
        ],
        judges: [
          asFixture({ component: "j", kind: ComponentKind.Judge, model: "m", provider: "p" }),
        ],
      },
    );
    const raw = { ...baselineOf({ core: section }), target: { name: "n", kind: "agent" } };

    const { report, compact } = read(put("full.json", raw));

    expect(report).toMatchObject({
      kind: "agboss.eval-run",
      suite: "desk-eval-suite",
      application: { name: "desk-application", version: "" },
      workflow: section.workflow,
      configHash: section.configHash,
      start: section.start,
      target: { name: "n", kind: "agent" },
      runs: section.runs,
      mode: section.mode,
      cascade: section.cascade,
      summary: section.summary,
      profile: "ci",
      models: section.models,
      judges: section.judges,
    });
    expect(report.startedAt).toEqual(new Date(0));
    expect(report.endedAt).toEqual(new Date(0));
    expect(compact?.tier).toBe(EvalTier.Core);
    expect(compact?.section.configHash).toBe(section.configHash);
    expect(report.cases[0]).toMatchObject({
      name: "a",
      caseHash: "hash-a",
      planned: 2,
      executed: 2,
      passed: 2,
      failed: 0,
      skipped: 0,
      stopReason: EvalStopReason.BudgetExceeded,
      isUnstable: true,
      runResults: [],
      tier: EvalTier.Core,
      cohorts: ["*"],
      isInvariant: true,
      metrics: metricsOf({ usd: 3 }),
    });
  });

  it("leaves out what the baseline did not keep: a target, a profile, models, judges, a stop reason, an invariant flag, metrics", () => {
    const section = sectionOf([caseOf("b", { isInvariant: false, metrics: undefined })]);

    const { report } = read(put("bare.json", baselineOf({ core: section })));

    for (const key of ["target", "profile", "models", "judges"])
      expect(report).not.toHaveProperty(key);
    for (const key of ["stopReason", "isInvariant", "metrics"])
      expect(report.cases[0]).not.toHaveProperty(key);
  });

  it("says which file is not there, and which is not JSON", () => {
    expect(() => read("missing.json")).toThrow(
      expect.objectContaining({
        code: "eval.run-not-found",
        message: "no run artifact at missing.json",
      }),
    );
    expect(() => read(put("junk.json", "{ nope"))).toThrow(
      "junk.json is not a run artifact this agboss reads: not JSON",
    );
  });

  it("names the first thing wrong with a baseline that does not read, and a baseline with no section for the tier", () => {
    const broken = { ...baselineOf({ core: sectionOf([]) }), suite: 7 };

    expect(() => read(put("broken.json", broken))).toThrow(
      /^broken\.json is not a run artifact this agboss reads: invalid agboss\.eval-baseline: suite: .+/u,
    );
    expect(() => read(put("empty.json", baselineOf({})))).toThrow(
      "empty.json is not a run artifact this agboss reads: agboss.eval-baseline with no section",
    );
  });

  it("reads anything else as a run artifact, which the artifact reader judges", () => {
    let message = "";
    try {
      read(put("other.json", { kind: "something-else" }));
    } catch (error) {
      message = error instanceof Error ? error.message : "";
    }
    expect(message).toMatch(/^other\.json is not a run artifact this agboss reads: /u);
    // the artifact reader's words, not the baseline reader's
    expect(message).not.toContain("agboss.eval-baseline");
  });

  it("names every field of a baseline that is wrong, in the order the reader found them", () => {
    const broken = { ...baselineOf({ core: sectionOf([]) }), suite: 7, application: 8 };

    expect(() => read(put("two.json", broken))).toThrow(
      /^two\.json is not a run artifact this agboss reads: invalid agboss\.eval-baseline: suite: .+; application: .+$/u,
    );
  });

  it("refuses a file that is not there as a usage error", () => {
    expect(() => read("missing.json")).toThrow(expect.objectContaining({ kind: "usage" }));
  });
});
