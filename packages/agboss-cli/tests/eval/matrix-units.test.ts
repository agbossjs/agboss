/**
 * #1476: the pieces of `agboss eval matrix` read on their own — the profiles it takes, how far a profile got under the one
 * shared cap and the failure that says so, where a candidate stands against the base, the report and the table, and the
 * judge's family per profile. Hand-built runs: no application, no model.
 */
import { describe, expect, it } from "vitest";
import { EvalBudgetLimit, EvalStopReason, type EvalRunReport } from "@agboss/core/eval";
import { SpendMeter } from "@agboss/core/internal";
import type { CommandContext } from "../../src/cli/context.js";
import type { CliError } from "../../src/cli/errors.js";
import {
  budgetFailureOf,
  isHalted,
  ProfileStatus,
  statusOf,
} from "../../src/eval/matrix-budget.js";
import { familyWarningsOf } from "../../src/eval/matrix-family.js";
import { matrixLines } from "../../src/eval/matrix-lines.js";
import { ParetoStatus, paretoOf, type ParetoAxes } from "../../src/eval/matrix-pareto.js";
import { profileContextOf, profilesOf } from "../../src/eval/matrix-profiles.js";
import { matrixReportOf, type MatrixProfileRun } from "../../src/eval/matrix-report.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const contextOf = (values: Record<string, string | boolean>): CommandContext =>
  asFixture<CommandContext>({ values, positionals: ["matrix"] });

describe("--profiles", () => {
  it("is the profiles in order, trimmed, the first the base", () => {
    expect(profilesOf(contextOf({ profiles: "prod, haiku ,a+b" }))).toEqual([
      "prod",
      "haiku",
      "a+b",
    ]);
  });

  it.each([
    ["", "needs profile names separated by commas"],
    ["prod", "needs at least 2 profiles"],
    ["prod,", "needs profile names separated by commas"],
    [",prod", "needs profile names separated by commas"],
    ["prod,prod", 'names "prod" twice'],
    ["a,b,a", 'names "a" twice'],
  ])("%j is a usage error", (given, message) => {
    expect(() => profilesOf(contextOf({ profiles: given }))).toThrow(message);
  });

  it("missing is a usage error naming the option", () => {
    expect(() => profilesOf(contextOf({}))).toThrow("option --profiles is required");
  });

  it.each([
    [undefined, "usage.option-missing"],
    ["", "usage.option-value"],
    ["a,a", "usage.option-value"],
    ["a", "usage.option-value"],
  ])("%j ends with the code %s, exit 2, and names the command's help", (given, code) => {
    const error = (() => {
      try {
        profilesOf(contextOf(given === undefined ? {} : { profiles: given }));
      } catch (caught) {
        return caught as CliError;
      }
      throw new Error("expected a refusal");
    })();

    expect([error.kind, error.code]).toEqual(["usage", code]);
    expect(error.message).toMatch(/ — see agboss help eval matrix$/);
  });

  it("each profile runs under --profile of its own and with the judge gate's cache off", () => {
    const own = profileContextOf(contextOf({ profiles: "a,b", "judge-gate-ttl": "24h" }), "b");

    expect(own.values).toMatchObject({ profile: "b", "judge-gate-ttl": "0", profiles: "a,b" });
  });
});

describe("how far a profile got under the one cap", () => {
  const reportOf = (isCut: boolean): EvalRunReport =>
    asFixture<EvalRunReport>({
      cases: [{ stopReason: isCut ? EvalStopReason.BudgetExceeded : undefined }],
    });

  it("complete when every suite ran whole, cut short when a run or a suite was left out", () => {
    expect(statusOf([reportOf(false)], 0)).toBe(ProfileStatus.Complete);
    expect(statusOf([], 0)).toBe(ProfileStatus.Complete);
    expect(statusOf([reportOf(true)], 0)).toBe(ProfileStatus.CutShort);
    expect(statusOf([reportOf(false)], 1)).toBe(ProfileStatus.CutShort);
    expect(statusOf([], 1)).toBe(ProfileStatus.CutShort);
  });

  it("the cap is halted when the meter reached a limit, and never without one", () => {
    expect(isHalted(undefined)).toBe(false);
    expect(isHalted(new SpendMeter({ maxSpendUsd: 1 as never }))).toBe(false);
    const meter = new SpendMeter({ maxTokens: 10 });
    expect(isHalted(meter)).toBe(false);
    meter.charge({ usd: 0, tokens: 9 });
    expect(isHalted(meter)).toBe(false);
    meter.charge({ usd: 0, tokens: 1 });
    expect(isHalted(meter)).toBe(true);
    expect(isHalted(new SpendMeter({ maxTokens: 0 }))).toBe(true);
  });

  const standings = (...statuses: ProfileStatus[]) =>
    statuses.map((status, at) => ({ profile: `p${String(at)}`, status }));

  it("no failure while every profile finished, whatever the meter says", () => {
    const exact = {
      maxSpendUsd: 1 as never,
      spentUsd: 1 as never,
      spentTokens: 5,
      exceeded: EvalBudgetLimit.Spend,
    };

    expect(
      budgetFailureOf(exact, standings(ProfileStatus.Complete, ProfileStatus.Complete)),
    ).toBeUndefined();
    expect(budgetFailureOf(undefined, [])).toBeUndefined();
  });

  it.each([[ProfileStatus.CutShort], [ProfileStatus.Skipped]])(
    "a profile that is %s is exit 8, fail closed, naming each profile's standing",
    (status) => {
      const failure = budgetFailureOf(
        {
          maxSpendUsd: 2 as never,
          spentUsd: 2.01234 as never,
          spentTokens: 9,
          exceeded: EvalBudgetLimit.Spend,
        },
        standings(ProfileStatus.Complete, status),
      );

      expect(failure).toMatchObject({ kind: "eval-blocked", code: "eval.budget-exceeded" });
      expect(failure?.message).toBe(
        `--max-spend $2 ($2.0123 spent) was reached by the matrix as a whole: p0 complete, p1 ${status} — a profile that did not finish is not compared`,
      );
    },
  );

  it("names the token cap when that is the limit, and a limit no meter named", () => {
    const tokens = budgetFailureOf(
      { maxTokens: 500, spentUsd: 0 as never, spentTokens: 612, exceeded: EvalBudgetLimit.Tokens },
      standings(ProfileStatus.Skipped),
    );
    const unnamed = budgetFailureOf(undefined, standings(ProfileStatus.CutShort));

    expect(tokens?.message).toContain("--max-tokens 500 (612 spent)");
    expect(unnamed?.message).toContain("a limit was reached");
  });
});

describe("where a candidate stands against the base", () => {
  const base: ParetoAxes = { quality: 0.5, usd: 1, tokens: 1000, latencyP50Ms: 100 };

  it.each([
    ["the same", base, ParetoStatus.Equal],
    ["better quality alone", { ...base, quality: 0.6 }, ParetoStatus.Dominates],
    ["cheaper alone", { ...base, usd: 0.5 }, ParetoStatus.Dominates],
    ["fewer tokens alone", { ...base, tokens: 900 }, ParetoStatus.Dominates],
    ["faster alone", { ...base, latencyP50Ms: 50 }, ParetoStatus.Dominates],
    ["worse quality alone", { ...base, quality: 0.4 }, ParetoStatus.Dominated],
    ["dearer alone", { ...base, usd: 1.5 }, ParetoStatus.Dominated],
    ["more tokens alone", { ...base, tokens: 1100 }, ParetoStatus.Dominated],
    ["slower alone", { ...base, latencyP50Ms: 150 }, ParetoStatus.Dominated],
    ["cheaper and worse", { ...base, usd: 0.5, quality: 0.4 }, ParetoStatus.Tradeoff],
    ["better and slower", { ...base, quality: 1, latencyP50Ms: 200 }, ParetoStatus.Tradeoff],
    [
      "better quality, cheaper, fewer tokens, faster",
      { quality: 1, usd: 0.1, tokens: 1, latencyP50Ms: 1 },
      ParetoStatus.Dominates,
    ],
    ["a difference below the epsilon", { ...base, usd: 1 + 1e-12 }, ParetoStatus.Equal],
  ])("%s is %s", (_name, candidate, status) => {
    expect(paretoOf(base, candidate)).toBe(status);
  });

  it("a difference of exactly the epsilon is none, and just over it is one", () => {
    const zero: ParetoAxes = { quality: 0, usd: 0, tokens: 0, latencyP50Ms: null };

    expect(paretoOf(zero, { ...zero, usd: 1e-9 })).toBe(ParetoStatus.Equal);
    expect(paretoOf(zero, { ...zero, usd: 2e-9 })).toBe(ParetoStatus.Dominated);
  });

  it("a latency one side lacks is no axis", () => {
    expect(paretoOf(base, { ...base, latencyP50Ms: null })).toBe(ParetoStatus.Equal);
    expect(paretoOf({ ...base, latencyP50Ms: null }, { ...base, latencyP50Ms: 9999 })).toBe(
      ParetoStatus.Equal,
    );
    expect(
      paretoOf({ ...base, latencyP50Ms: null }, { ...base, usd: 0.5, latencyP50Ms: null }),
    ).toBe(ParetoStatus.Dominates);
  });
});

/** One case report: passed or not, its cohorts and what its runs cost. */
const caseOf = (name: string, passed: boolean, usd: number, cohorts: string[] = ["*"]) => ({
  name,
  caseHash: `hash-${name}`,
  planned: 1,
  executed: 1,
  passed: passed ? 1 : 0,
  failed: passed ? 0 : 1,
  skipped: 0,
  passAtK: passed,
  passHatK: passed,
  isUnstable: false,
  runResults: [],
  cohorts,
  metrics: { usd, tokens: 100, latencyMs: 10, retryRate: 0 },
});

const reportOf = (suite: string, cases: ReturnType<typeof caseOf>[]): EvalRunReport =>
  asFixture<EvalRunReport>({
    suite,
    runs: 1,
    configHash: "c",
    cases,
    policy: { sliceTolerance: 0 },
    summary: {
      cases: cases.length,
      passAtK: cases.filter((one) => one.passAtK).length,
      passHatK: cases.filter((one) => one.passHatK).length,
    },
    spend: { totalUsd: cases.reduce((sum, one) => sum + one.metrics.usd, 0) },
  });

const runOf = (
  profile: string,
  status: ProfileStatus,
  reports: EvalRunReport[],
): MatrixProfileRun => ({ profile, status, reports });

describe("the report of a matrix", () => {
  const suite = (passes: [boolean, boolean], usd: number) =>
    reportOf("lookup-eval-suite", [
      caseOf("a", passes[0], usd, ["*", "intent:x"]),
      caseOf("b", passes[1], usd, ["*", "intent:y"]),
    ]);

  it("one row per profile, the base first, each candidate's standing against it, cohorts weighed by their cases", () => {
    const report = matrixReportOf([
      runOf("prod", ProfileStatus.Complete, [suite([true, true], 1)]),
      runOf("cheap", ProfileStatus.Complete, [suite([true, true], 0.1)]),
      runOf("weak", ProfileStatus.Complete, [suite([true, false], 0.5)]),
    ]);

    expect(report).toMatchObject({
      kind: "agboss.eval-matrix",
      schemaVersion: 1,
      base: "prod",
      suites: ["lookup-eval-suite"],
    });
    expect(
      report.profiles.map((one) => [
        one.profile,
        one.pareto,
        one.cases,
        one.passAtK,
        one.passHatK,
        one.suites,
      ]),
    ).toEqual([
      ["prod", ParetoStatus.Base, 2, 2, 2, 1],
      ["cheap", ParetoStatus.Dominates, 2, 2, 2, 1],
      ["weak", ParetoStatus.Tradeoff, 2, 1, 1, 1],
    ]);
    expect(report.profiles.map((one) => one.spentUsd)).toEqual([2, 0.2, 1]);
    expect(report.comparisons.map((one) => [one.profile, one.suite, one.comparison.file])).toEqual([
      ["cheap", "lookup-eval-suite", "profile prod"],
      ["weak", "lookup-eval-suite", "profile prod"],
    ]);
    const weakY = report.slices.find((one) => one.profile === "weak" && one.cohort === "intent:y");
    expect(weakY).toMatchObject({ cases: 1, baseRate: 1, candidateRate: 0, isRegressed: true });
    const weakAll = report.slices.find((one) => one.profile === "weak" && one.cohort === "*");
    expect(weakAll).toMatchObject({ cases: 2, baseRate: 1, candidateRate: 0.5, isRegressed: true });
    expect(
      report.slices.find((one) => one.profile === "cheap" && one.cohort === "*"),
    ).toMatchObject({ isRegressed: false });
  });

  it("weighs a cohort's rate over several suites by the cases each holds", () => {
    const one = reportOf("one", [caseOf("a", true, 1), caseOf("b", true, 1), caseOf("c", true, 1)]);
    const two = reportOf("two", [caseOf("d", true, 1)]);
    const worseOne = reportOf("one", [
      caseOf("a", true, 1),
      caseOf("b", true, 1),
      caseOf("c", false, 1),
    ]);
    const worseTwo = reportOf("two", [caseOf("d", false, 1)]);

    const report = matrixReportOf([
      runOf("prod", ProfileStatus.Complete, [one, two]),
      runOf("next", ProfileStatus.Complete, [worseOne, worseTwo]),
    ]);

    expect(report.slices).toHaveLength(1);
    expect(report.slices[0]).toMatchObject({
      cohort: "*",
      cases: 4,
      baseRate: 1,
      candidateRate: 0.5,
    });
  });

  it("a base that ran no case has a quality of 0, not a share of nothing: a candidate that passes is better on it", () => {
    const report = matrixReportOf([
      runOf("prod", ProfileStatus.Complete, []),
      runOf("next", ProfileStatus.Complete, [
        reportOf("lookup-eval-suite", [caseOf("a", true, 0)]),
      ]),
    ]);

    expect(report.profiles[0]).toMatchObject({ cases: 0, passHatK: 0, pareto: ParetoStatus.Base });
    // better on quality (1 against 0), worse on tokens (100 against 0): a trade-off; a quality of NaN would be no axis at all
    expect(report.profiles[1]?.pareto).toBe(ParetoStatus.Tradeoff);
  });

  it("a profile that did not finish is incomplete and compared with nothing, the base's too", () => {
    const whole = suite([true, true], 1);
    const cut = matrixReportOf([
      runOf("prod", ProfileStatus.Complete, [whole]),
      runOf("cheap", ProfileStatus.CutShort, [whole]),
      runOf("weak", ProfileStatus.Skipped, []),
    ]);
    const baseCut = matrixReportOf([
      runOf("prod", ProfileStatus.CutShort, [whole]),
      runOf("cheap", ProfileStatus.Complete, [whole]),
    ]);

    expect(cut.profiles.map((one) => [one.status, one.pareto])).toEqual([
      [ProfileStatus.Complete, ParetoStatus.Base],
      [ProfileStatus.CutShort, ParetoStatus.Incomplete],
      [ProfileStatus.Skipped, ParetoStatus.Incomplete],
    ]);
    expect(cut.comparisons).toEqual([]);
    expect(cut.slices).toEqual([]);
    expect(cut.profiles[2]).toMatchObject({ cases: 0, suites: 0, spentUsd: 0, passHatK: 0 });
    expect(baseCut.profiles.map((one) => one.pareto)).toEqual([
      ParetoStatus.Incomplete,
      ParetoStatus.Incomplete,
    ]);
    expect(baseCut.comparisons).toEqual([]);
  });

  it("a suite only the candidate ran is not compared", () => {
    const report = matrixReportOf([
      runOf("prod", ProfileStatus.Complete, [reportOf("one", [caseOf("a", true, 1)])]),
      runOf("next", ProfileStatus.Complete, [
        reportOf("one", [caseOf("a", true, 1)]),
        reportOf("two", [caseOf("b", true, 1)]),
      ]),
    ]);

    expect(report.comparisons.map((one) => one.suite)).toEqual(["one"]);
    expect(report.suites).toEqual(["one", "two"]);
  });

  it("a profile that ran nothing has a quality of 0, not NaN: two of them are equal", () => {
    const report = matrixReportOf([
      runOf("prod", ProfileStatus.Complete, []),
      runOf("next", ProfileStatus.Complete, []),
    ]);

    expect(report.profiles.map((one) => one.pareto)).toEqual([
      ParetoStatus.Base,
      ParetoStatus.Equal,
    ]);
  });

  it("quality is the share of cases whose pass^k holds, whatever their number", () => {
    const base = reportOf("s", [caseOf("a", true, 1), caseOf("b", false, 1)]);
    // the same share (2 of 4), the same cost, more tokens: worse, never better
    const next = reportOf("s", [
      caseOf("a", true, 0.5),
      caseOf("b", true, 0.5),
      caseOf("c", false, 0.5),
      caseOf("d", false, 0.5),
    ]);

    const report = matrixReportOf([
      runOf("prod", ProfileStatus.Complete, [base]),
      runOf("next", ProfileStatus.Complete, [next]),
    ]);

    expect(report.profiles[1]?.pareto).toBe(ParetoStatus.Dominated);
  });

  it("lists cohorts and suites in order, whatever order they ran in", () => {
    const one = (suite: string) =>
      reportOf(suite, [caseOf("a", true, 1, ["intent:z", "*", "intent:a"])]);

    const report = matrixReportOf([
      runOf("prod", ProfileStatus.Complete, [one("two"), one("one")]),
      runOf("next", ProfileStatus.Complete, [one("two"), one("one")]),
    ]);

    expect(report.suites).toEqual(["one", "two"]);
    expect(report.slices.map((slice) => slice.cohort)).toEqual(["*", "intent:a", "intent:z"]);
  });

  it("orders the cohorts of suites that each have their own, by name", () => {
    const report = matrixReportOf([
      runOf("prod", ProfileStatus.Complete, [
        reportOf("one", [caseOf("a", true, 1, ["intent:b"])]),
        reportOf("two", [caseOf("b", true, 1, ["intent:a"])]),
      ]),
      runOf("next", ProfileStatus.Complete, [
        reportOf("one", [caseOf("a", true, 1, ["intent:b"])]),
        reportOf("two", [caseOf("b", true, 1, ["intent:a"])]),
      ]),
    ]);

    expect(report.slices.map((slice) => slice.cohort)).toEqual(["intent:a", "intent:b"]);
  });

  it("a cohort is regressed when any suite's tolerance was passed in it, not only when all were", () => {
    const report = matrixReportOf([
      runOf("prod", ProfileStatus.Complete, [
        reportOf("one", [caseOf("a", true, 1)]),
        reportOf("two", [caseOf("b", true, 1)]),
      ]),
      runOf("next", ProfileStatus.Complete, [
        reportOf("one", [caseOf("a", false, 1)]),
        reportOf("two", [caseOf("b", true, 1)]),
      ]),
    ]);

    expect(report.slices).toEqual([
      {
        profile: "next",
        cohort: "*",
        cases: 2,
        baseRate: 1,
        candidateRate: 0.5,
        isRegressed: true,
      },
    ]);
  });

  it("a matrix with no profile is a bug, not a report", () => {
    expect(() => matrixReportOf([])).toThrow("a matrix has a base profile");
  });

  it("prints the table with the base marked, the cohorts that fell and the cases that regressed", () => {
    const lines = matrixLines(
      matrixReportOf([
        runOf("prod", ProfileStatus.Complete, [suite([true, true], 1)]),
        runOf("weak", ProfileStatus.Complete, [suite([true, false], 0.5)]),
      ]),
    );

    expect(lines[0]).toMatch(
      /^profile\s+status\s+pass@k\s+pass\^k\s+USD\s+tokens\s+p50\s+p95\s+pareto$/,
    );
    expect(lines[1]).toMatch(
      /^prod \(base\)\s+complete\s+2\/2\s+2\/2\s+\$2\.0000\s+200\s+10ms\s+10ms\s+base$/,
    );
    expect(lines[2]).toMatch(
      /^weak\s+complete\s+1\/2\s+1\/2\s+\$1\.0000\s+200\s+10ms\s+10ms\s+tradeoff$/,
    );
    expect(lines).toContain("slice intent:y · weak: pass rate 1.00 → 0.00 over 1 case (regressed)");
    expect(lines).toContain("slice * · weak: pass rate 1.00 → 0.50 over 2 cases (regressed)");
    expect(lines).toContain("regressed · weak · lookup-eval-suite: b");
  });

  it("prints exactly the table, the cohorts and the regressed cases, padded to the longest cell", () => {
    const suiteOf = (cases: ReturnType<typeof caseOf>[]) => reportOf("lookup-eval-suite", cases);
    const lines = matrixLines(
      matrixReportOf([
        runOf("prod", ProfileStatus.Complete, [
          suiteOf([
            caseOf("a", true, 1, ["*", "intent:x"]),
            caseOf("b", true, 1, ["*", "intent:y"]),
          ]),
        ]),
        runOf("weak-model", ProfileStatus.Complete, [
          suiteOf([
            caseOf("a", true, 0.5, ["*", "intent:x"]),
            caseOf("b", false, 0.5, ["*", "intent:y"]),
          ]),
        ]),
      ]),
    );

    expect(lines).toEqual([
      "profile      status    pass@k  pass^k  USD      tokens  p50   p95   pareto",
      "prod (base)  complete  2/2     2/2     $2.0000  200     10ms  10ms  base",
      "weak-model   complete  1/2     1/2     $1.0000  200     10ms  10ms  tradeoff",
      "slice * · weak-model: pass rate 1.00 → 0.50 over 2 cases (regressed)",
      "slice intent:x · weak-model: pass rate 1.00 → 1.00 over 1 case",
      "slice intent:y · weak-model: pass rate 1.00 → 0.00 over 1 case (regressed)",
      "regressed · weak-model · lookup-eval-suite: b",
    ]);
  });

  it("says nothing of regressed cases when none regressed", () => {
    const whole = reportOf("s", [caseOf("a", true, 1)]);

    const lines = matrixLines(
      matrixReportOf([
        runOf("prod", ProfileStatus.Complete, [whole]),
        runOf("next", ProfileStatus.Complete, [whole]),
      ]),
    );

    expect(lines).toHaveLength(4);
    expect(lines.slice(-1)).toEqual(["slice * · next: pass rate 1.00 → 1.00 over 1 case"]);
  });

  it("prints a latency nobody measured as a dash and a cohort that held without the word", () => {
    const nothing = reportOf("s", []);
    const lines = matrixLines(
      matrixReportOf([
        runOf("prod", ProfileStatus.Complete, [reportOf("s", [caseOf("a", true, 1)])]),
        runOf("next", ProfileStatus.Skipped, []),
      ]),
    );

    expect(lines[2]).toMatch(/^next\s+skipped\s+0\/0\s+0\/0\s+\$0\.0000\s+0\s+-\s+-\s+incomplete$/);
    expect(nothing.cases).toEqual([]);
    const held = matrixLines(
      matrixReportOf([
        runOf("prod", ProfileStatus.Complete, [reportOf("s", [caseOf("a", true, 1)])]),
        runOf("next", ProfileStatus.Complete, [reportOf("s", [caseOf("a", true, 1)])]),
      ]),
    );
    expect(held).toContain("slice * · next: pass rate 1.00 → 1.00 over 1 case");
  });
});

describe("[judge.same-model-family] per profile", () => {
  const ranOn = (agent: string, judge: string): EvalRunReport =>
    asFixture<EvalRunReport>({
      suite: "refunds-eval-suite",
      models: [{ component: "refund-agent", model: agent }],
      judges: [{ component: "tone-judge", model: judge }],
    });

  it("warns when a profile gives the judge the family of the agent it judges", () => {
    expect(familyWarningsOf("gemini", ranOn("google/gemini-3", "google/gemini-3-flash"))).toEqual([
      "[judge.same-model-family] profile gemini, refunds-eval-suite: judge tone-judge (google/gemini-3-flash) is of the family google of refund-agent (google/gemini-3) — a judge grades its own family's answers too kindly",
    ]);
  });

  it("is quiet where the judge is of another family, or a model has none", () => {
    expect(familyWarningsOf("prod", ranOn("openai/gpt-6", "anthropic/claude-sonnet-5"))).toEqual(
      [],
    );
    expect(familyWarningsOf("local", ranOn("my-model", "my-model"))).toEqual([]);
    expect(familyWarningsOf("none", asFixture<EvalRunReport>({ suite: "s" }))).toEqual([]);
  });

  it("reads a run that has models but no judges, and one that has judges but no models", () => {
    const models = asFixture<EvalRunReport>({
      suite: "s",
      models: [{ component: "a", model: "openai/gpt-6" }],
    });
    const judges = asFixture<EvalRunReport>({
      suite: "s",
      judges: [{ component: "j", model: "openai/gpt-6" }],
    });

    expect(familyWarningsOf("p", models)).toEqual([]);
    expect(familyWarningsOf("p", judges)).toEqual([]);
  });

  it("says each pair once", () => {
    const report = asFixture<EvalRunReport>({
      suite: "s",
      models: [
        { component: "a", model: "openai/gpt-6" },
        { component: "a", model: "openai/gpt-6" },
      ],
      judges: [{ component: "j", model: "gpt-6-mini" }],
    });

    expect(familyWarningsOf("p", report)).toHaveLength(1);
  });
});
