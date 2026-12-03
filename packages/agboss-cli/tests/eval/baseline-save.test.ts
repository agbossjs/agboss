/**
 * #864: `--save-baseline` writes what the run measured as the suite's baseline — and refuses a run that
 * a limit cut short or that has a case which did not pass every run.
 */
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EVAL_RUN_KIND,
  EVAL_RUN_SCHEMA_VERSION,
  EvalBudgetLimit,
  EvalCascade,
  EvalRunMode,
  EvalStopReason,
  type EvalCaseReport,
  type EvalRunReport,
  type EvalRunSummary,
} from "@agboss/core/eval";
import { usd } from "@agboss/core/units";
import type { CommandContext } from "../../src/cli/context.js";
import { budgetFailure, isCutShort, savedBaselineOf } from "../../src/eval/baseline-save.js";

const caseOf = (name: string, over: Partial<EvalCaseReport> = {}): EvalCaseReport => ({
  name,
  caseHash: "h",
  planned: 2,
  executed: 2,
  passed: 2,
  failed: 0,
  skipped: 0,
  passAtK: true,
  passHatK: true,
  isUnstable: false,
  runResults: [],
  ...over,
});

const SUMMARY: EvalRunSummary = {
  cases: 1,
  passAtK: 1,
  passAtKUnknown: 0,
  plannedRuns: 4,
  executedRuns: 4,
  skippedRuns: 0,
  passHatK: 1,
  passHatKUnknown: 0,
  unstable: 0,
  judgeCalls: 0,
  skippedByCascade: 0,
};

const reportOf = (
  cases: readonly EvalCaseReport[],
  over: Partial<EvalRunReport> = {},
): EvalRunReport => ({
  kind: EVAL_RUN_KIND,
  schemaVersion: EVAL_RUN_SCHEMA_VERSION,
  suite: "desk-eval-suite",
  application: { name: "a", version: "1" },
  workflow: { name: "w", version: "1" },
  configHash: "c",
  start: "s",
  runs: 2,
  mode: EvalRunMode.StabilityMeasurement,
  cascade: EvalCascade.StopAtFirstFailure,
  startedAt: new Date(0),
  endedAt: new Date(0),
  cases,
  summary: SUMMARY,
  spend: { executionUsd: usd(0), judgeUsd: usd(0), totalUsd: usd(0) },
  ...over,
});

const contextOf = (cwd: string, values: Record<string, string>): CommandContext => ({
  command: "eval run",
  values,
  positionals: [],
  json: false,
  io: { stdout: process.stdout, stderr: process.stderr, env: {}, cwd },
  say: () => undefined,
  warn: () => undefined,
});

describe("#864: savedBaselineOf", () => {
  it("writes the file given", () => {
    const cwd = mkdtempSync(join(tmpdir(), "agboss-save-"));

    const saved = savedBaselineOf(
      contextOf(cwd, { "save-baseline": "out/b.json" }),
      "desk-eval-suite",
      reportOf([caseOf("a")]),
    );

    expect(saved).toEqual({ file: "out/b.json" });
    expect(JSON.parse(readFileSync(join(cwd, "out", "b.json"), "utf8"))).toMatchObject({
      kind: "agboss.eval-baseline",
      suite: "desk-eval-suite",
    });
  });

  it("with no file: <baseline-dir>/<suite>.baseline.json, the profile in the name", () => {
    const cwd = mkdtempSync(join(tmpdir(), "agboss-save-"));

    const plain = savedBaselineOf(
      contextOf(cwd, { "save-baseline": "" }),
      "desk-eval-suite",
      reportOf([caseOf("a")]),
    );
    const profiled = savedBaselineOf(
      contextOf(cwd, { "save-baseline": "", "baseline-dir": "b", profile: "economy,eu" }),
      "desk-eval-suite",
      reportOf([caseOf("a")]),
    );

    expect(plain.file).toBe("eval-suites/baselines/desk-eval-suite.baseline.json");
    expect(profiled.file).toBe("b/desk-eval-suite.economy+eu.baseline.json");
    expect(existsSync(join(cwd, "eval-suites/baselines/desk-eval-suite.baseline.json"))).toBe(true);
  });

  it("does nothing without --save-baseline", () => {
    const cwd = mkdtempSync(join(tmpdir(), "agboss-save-"));

    expect(savedBaselineOf(contextOf(cwd, {}), "desk-eval-suite", reportOf([caseOf("a")]))).toEqual(
      {},
    );
  });

  it("refuses a run with a case that did not pass every run, an unknown one included, and writes nothing", () => {
    const cwd = mkdtempSync(join(tmpdir(), "agboss-save-"));
    const run = reportOf([
      caseOf("fine"),
      caseOf("failed", { passHatK: false, passed: 0, failed: 2 }),
      caseOf("unknown", { passHatK: "unknown" }),
    ]);

    const saved = savedBaselineOf(contextOf(cwd, { "save-baseline": "b.json" }), "s", run);

    expect(saved.failure).toMatchObject({
      kind: "quality",
      code: "eval.baseline-broken",
      message: "no baseline was saved: 2 cases did not pass every run — failed, unknown",
    });
    expect(existsSync(join(cwd, "b.json"))).toBe(false);
  });

  it("refuses a run a limit cut short: eval.budget-exceeded", () => {
    const cwd = mkdtempSync(join(tmpdir(), "agboss-save-"));
    const run = reportOf(
      [
        caseOf("a", {
          stopReason: EvalStopReason.BudgetExceeded,
          skipped: 2,
          executed: 0,
          passed: 0,
          passAtK: "unknown",
          passHatK: "unknown",
        }),
      ],
      {
        summary: { ...SUMMARY, plannedRuns: 2, executedRuns: 0, skippedRuns: 2 },
        budget: {
          maxSpendUsd: usd(1),
          spentUsd: usd(1.2),
          spentTokens: 10,
          exceeded: EvalBudgetLimit.Spend,
        },
      },
    );

    const saved = savedBaselineOf(contextOf(cwd, { "save-baseline": "b.json" }), "s", run);

    expect(isCutShort(run)).toBe(true);
    expect(saved.failure).toMatchObject({ kind: "blocked", code: "eval.budget-exceeded" });
    expect(saved.failure?.message).toBe(
      "--max-spend $1 ($1.2000 spent) was reached: 0 of 2 runs ran, 2 were skipped: no baseline was saved",
    );
    expect(existsSync(join(cwd, "b.json"))).toBe(false);
  });

  it("a limit reached by the very last run cuts nothing short", () => {
    const run = reportOf([caseOf("a")], {
      budget: { maxTokens: 5, spentUsd: usd(0), spentTokens: 5, exceeded: EvalBudgetLimit.Tokens },
    });

    expect(isCutShort(run)).toBe(false);
  });

  it("names a token limit by tokens", () => {
    const run = reportOf([], {
      summary: { ...SUMMARY, plannedRuns: 4, executedRuns: 1, skippedRuns: 3 },
      budget: {
        maxTokens: 100,
        spentUsd: usd(0),
        spentTokens: 120,
        exceeded: EvalBudgetLimit.Tokens,
      },
    });

    expect(budgetFailure(run, false).message).toBe(
      "--max-tokens 100 (120 spent) was reached: 1 of 4 runs ran, 3 were skipped",
    );
  });
});
