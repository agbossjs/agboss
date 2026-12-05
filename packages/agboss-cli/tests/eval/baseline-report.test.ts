/**
 * #864, #866: what a run says against its baseline — the file a baseline is kept in, the baseline `--baseline` names, the table
 * with its cohort and budget lines, and the quality failure (exit 5) with its code.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CaseComparison,
  EvalParetoMetric,
  EvalTier,
  type EvalCaseComparison,
  type EvalCasePasses,
  type EvalParetoBreach,
  type EvalRunComparison,
  type EvalSliceComparison,
} from "@agboss/core/eval";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import {
  DEFAULT_BASELINE_DIR,
  baselineFileNameOf,
  baselineOf,
  comparisonLines,
  defaultBaselinePathOf,
  gateLines,
  regressionFailure,
} from "../../src/eval/baseline.js";
import { baselineOf as compactOf, caseOf, sectionOf } from "./baseline-fixtures.js";

const contextOf = (cwd: string, values: Record<string, string | boolean> = {}): CommandContext => ({
  command: "eval run",
  values,
  positionals: [],
  json: false,
  io: { stdout: process.stdout, stderr: process.stderr, env: {}, cwd },
  say: () => undefined,
  warn: () => undefined,
});

const passes = (passed: number, executed: number, planned = executed): EvalCasePasses => ({
  passed,
  executed,
  planned,
});

const found = (
  name: string,
  comparison: CaseComparison,
  baseline?: EvalCasePasses,
  candidate?: EvalCasePasses,
): EvalCaseComparison => ({
  name,
  comparison,
  ...(baseline === undefined ? {} : { baseline }),
  ...(candidate === undefined ? {} : { candidate }),
});

const comparisonOf = (over: Partial<EvalRunComparison> = {}): EvalRunComparison => ({
  file: "b.json",
  configHash: "c",
  runs: 2,
  cases: [],
  regressed: [],
  ...over,
});

const slice = (over: Partial<EvalSliceComparison> = {}): EvalSliceComparison => ({
  cohort: "topic:refunds",
  cases: 3,
  baselineRate: 1,
  candidateRate: 0.5,
  tolerance: 0.1,
  isRegressed: true,
  ...over,
});

const budget = (over: Partial<EvalParetoBreach> = {}): EvalParetoBreach => ({
  metric: EvalParetoMetric.Cost,
  baseline: 1,
  candidate: 1.5,
  limit: 0.2,
  ...over,
});

describe("the file of a suite's baseline", () => {
  it("is <suite>.baseline.json, with a profile list joined by +", () => {
    expect(baselineFileNameOf("desk", undefined)).toBe("desk.baseline.json");
    expect(baselineFileNameOf("desk", "")).toBe("desk.baseline.json");
    expect(baselineFileNameOf("desk", "prod")).toBe("desk.prod.baseline.json");
    expect(baselineFileNameOf("desk", "a,b,c")).toBe("desk.a+b+c.baseline.json");
  });

  it("is kept in eval-suites/baselines unless --baseline-dir says otherwise, per --profile", () => {
    expect(DEFAULT_BASELINE_DIR).toBe("eval-suites/baselines");
    expect(defaultBaselinePathOf(contextOf("/w"), "desk")).toBe(
      join("eval-suites/baselines", "desk.baseline.json"),
    );
    expect(
      defaultBaselinePathOf(contextOf("/w", { "baseline-dir": "b", profile: "x,y" }), "desk"),
    ).toBe(join("b", "desk.x+y.baseline.json"));
  });
});

describe("baselineOf", () => {
  const project = (): string => {
    const cwd = mkdtempSync(join(tmpdir(), "agboss-baseline-report-"));
    mkdirSync(join(cwd, "eval-suites/baselines"), { recursive: true });
    return cwd;
  };
  const write = (cwd: string, file: string, suite = "desk-eval-suite"): void => {
    const raw = { ...compactOf({ core: sectionOf([caseOf("a")]) }), suite };
    writeFileSync(join(cwd, file), JSON.stringify(raw));
  };

  it("is none for a suite that has saved no baseline", () => {
    expect(baselineOf(contextOf(project()), "desk-eval-suite", EvalTier.Core)).toBeUndefined();
  });

  it("reads the suite's own file when it is there, and the file --baseline names before it", () => {
    const cwd = project();
    write(cwd, "eval-suites/baselines/desk-eval-suite.baseline.json");
    write(cwd, "mine.json");
    const own = baselineOf(contextOf(cwd), "desk-eval-suite", EvalTier.Core);
    expect(own?.file).toBe(join("eval-suites/baselines", "desk-eval-suite.baseline.json"));
    expect(own?.report.suite).toBe("desk-eval-suite");
    expect(own?.compact?.tier).toBe(EvalTier.Core);
    const given = baselineOf(
      contextOf(cwd, { baseline: "mine.json" }),
      "desk-eval-suite",
      EvalTier.Core,
    );
    expect(given?.file).toBe("mine.json");
  });

  it("is none under --no-baseline, and refuses both options given together", () => {
    const cwd = project();
    write(cwd, "eval-suites/baselines/desk-eval-suite.baseline.json");
    expect(
      baselineOf(contextOf(cwd, { "no-baseline": true }), "desk-eval-suite", EvalTier.Core),
    ).toBeUndefined();
    let thrown: unknown;
    try {
      baselineOf(
        contextOf(cwd, { "no-baseline": true, baseline: "mine.json" }),
        "desk-eval-suite",
        EvalTier.Core,
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CliError);
    expect(thrown).toMatchObject({
      kind: "usage",
      code: "usage.option-value",
      message:
        "options --baseline and --no-baseline cannot be given together — see agboss help eval run",
    });
  });

  it("refuses a baseline --baseline names that is not there, though the suite has none of its own", () => {
    const cwd = project();

    expect(() =>
      baselineOf(contextOf(cwd, { baseline: "nope.json" }), "desk-eval-suite", EvalTier.Core),
    ).toThrow(
      expect.objectContaining({
        kind: "usage",
        code: "eval.run-not-found",
        message: "no run artifact at nope.json",
      }),
    );
  });

  it("refuses a baseline of another suite, naming both", () => {
    const cwd = project();
    write(cwd, "mine.json", "other-eval-suite");
    expect(() =>
      baselineOf(contextOf(cwd, { baseline: "mine.json" }), "desk-eval-suite", EvalTier.Core),
    ).toThrow(
      "mine.json is not a run artifact this agboss reads: a run of other-eval-suite, not of desk-eval-suite",
    );
  });
});

describe("comparisonLines", () => {
  it("is a table of the cases: baseline, candidate, verdict; passes cut short say of how many were planned", () => {
    const lines = comparisonLines(
      comparisonOf({
        cases: [
          found("short-case", CaseComparison.Unchanged, passes(2, 2), passes(1, 2, 4)),
          found("b", CaseComparison.Regressed, passes(2, 2), passes(0, 2)),
          found("new", CaseComparison.New, undefined, passes(2, 2)),
          found("gone", CaseComparison.Removed, passes(1, 1)),
          found("q", CaseComparison.FlakyOnBaseline, passes(1, 2), passes(1, 2)),
          found("i", CaseComparison.Improved, passes(0, 2), passes(2, 2)),
          found("ch", CaseComparison.Changed, passes(2, 2), passes(2, 2)),
        ],
      }),
    );
    expect(lines).toEqual([
      "case        baseline  candidate  verdict",
      "short-case  2/2       1/2 of 4   unchanged",
      "b           2/2       0/2        regressed",
      "new         —         2/2        new",
      "gone        1/1       —          removed",
      "q           1/2       1/2        flaky-on-baseline (quarantined)",
      "i           0/2       2/2        improved",
      "ch          2/2       2/2        changed (not compared)",
      "1 regressed · 1 improved · 1 unchanged · 1 quarantined · 1 new · 1 removed · 1 changed",
    ]);
  });

  it("pads each column to its widest cell, never the verdict, and puts the cohort and budget lines after the counts", () => {
    const lines = comparisonLines(
      comparisonOf({
        cases: [found("a", CaseComparison.Unchanged, passes(1, 1), passes(1, 1))],
        slices: [slice()],
        pareto: [budget()],
      }),
    );
    expect(lines).toEqual([
      "case  baseline  candidate  verdict",
      "a     1/1       1/1        unchanged",
      "1 unchanged",
      "slice topic:refunds: pass rate 1.00 → 0.50 over 3 cases, tolerance 0.10 (regressed)",
      "pareto cost: +50% over the baseline, budget +20% (over)",
    ]);
  });

  it("has no counts for no cases", () => {
    expect(comparisonLines(comparisonOf())).toEqual(["case  baseline  candidate  verdict", ""]);
  });
});

describe("gateLines", () => {
  it("names the cohorts that fell past their tolerance, not those within it; a cohort of one case says case", () => {
    expect(
      gateLines(
        comparisonOf({
          slices: [slice({ cases: 1, cohort: "*" }), slice({ cohort: "ok", isRegressed: false })],
        }),
      ),
    ).toEqual(["slice *: pass rate 1.00 → 0.50 over 1 case, tolerance 0.10 (regressed)"]);
  });

  it("names a budget over the baseline by its share, and a budget with no baseline (the retry rate) by its rate", () => {
    expect(
      gateLines(
        comparisonOf({
          pareto: [
            budget({ metric: EvalParetoMetric.Tokens, baseline: 200, candidate: 300, limit: 0.25 }),
            budget({
              metric: EvalParetoMetric.RetryRate,
              baseline: undefined,
              candidate: 0.4,
              limit: 0.1,
            }),
          ],
        }),
      ),
    ).toEqual([
      "pareto tokens: +50% over the baseline, budget +25% (over)",
      "pareto retry-rate: 0.40 of the runs, budget 0.10 (over)",
    ]);
  });

  it("is empty for a comparison with neither", () => {
    expect(gateLines(comparisonOf())).toEqual([]);
  });
});

describe("regressionFailure", () => {
  it("is none when nothing regressed, no cohort fell and no budget is over", () => {
    expect(regressionFailure(comparisonOf())).toBeUndefined();
    expect(
      regressionFailure(comparisonOf({ slices: [slice({ isRegressed: false })], pareto: [] })),
    ).toBeUndefined();
  });

  it("is eval.regressed, naming the cases, and says case in the singular for one", () => {
    const one = regressionFailure(comparisonOf({ regressed: ["a"] }));
    expect(one).toBeInstanceOf(CliError);
    expect(one).toMatchObject({
      kind: "quality",
      code: "eval.regressed",
      message: "1 case regressed against b.json: a",
    });
    expect(regressionFailure(comparisonOf({ regressed: ["a", "b"] }))?.message).toBe(
      "2 cases regressed against b.json: a, b",
    );
  });

  it("names the cases only when cases regressed: the cohorts and budgets are the cause the table shows", () => {
    expect(
      regressionFailure(comparisonOf({ regressed: ["a"], slices: [slice()], pareto: [budget()] }))
        ?.message,
    ).toBe("1 case regressed against b.json: a");
  });

  it("is eval.slice-regressed for a cohort, its singular and plural, with the budgets beside it", () => {
    const one = regressionFailure(
      comparisonOf({ slices: [slice(), slice({ isRegressed: false, cohort: "x" })] }),
    );
    expect(one).toMatchObject({
      kind: "quality",
      code: "eval.slice-regressed",
      message: "1 cohort fell past its tolerance against b.json: topic:refunds",
    });
    expect(
      regressionFailure(
        comparisonOf({ slices: [slice(), slice({ cohort: "y" })], pareto: [budget()] }),
      )?.message,
    ).toBe(
      "2 cohorts fell past their tolerance against b.json: topic:refunds, y; over the Pareto budget against b.json: cost",
    );
  });

  it("is eval.pareto-regressed for a budget alone, naming each metric", () => {
    expect(
      regressionFailure(
        comparisonOf({
          pareto: [budget(), budget({ metric: EvalParetoMetric.Latency })],
        }),
      ),
    ).toMatchObject({
      kind: "quality",
      code: "eval.pareto-regressed",
      message: "over the Pareto budget against b.json: cost, latency",
    });
  });
});
