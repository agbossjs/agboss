/**
 * #1629 (verdict plumbing): what `gate run` keeps of a failed or passed eval stage and of a stop for the verdict summary —
 * names, codes and numbers, never what a case said, a judge reasoned or a hidden case was called.
 */
import { describe, expect, it } from "vitest";
import {
  CheckStatus,
  EvalCheckKind,
  type EvalCaseReport,
  type EvalRunReport,
} from "@agboss/core/eval";
import { FailureAttribution } from "@agboss/core/internal";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { CliError } from "../../src/cli/errors.js";
import { caseNextCommandOf, problemNextCommandsOf } from "../../src/cli/gate-next-command.js";
import { problemSummaryOf, problemsOf } from "../../src/cli/gate-problems.js";
import { caseVerdictsOf, holdoutFindingOf } from "../../src/cli/gate-verdicts.js";

const PII = "SECRET_CUSTOMER_PII_991";
const PROSE = "JUDGE_PROSE_QUOTE_992";
const EVIDENCE = "EVIDENCE_FREE_TEXT_993";

interface RunSpec {
  readonly passed: boolean;
  readonly checks?: readonly { check: string; kind: EvalCheckKind; status: CheckStatus }[];
  readonly error?: { code: string; message: string };
}

const caseOf = (name: string, runs: readonly RunSpec[], more: Partial<EvalCaseReport> = {}) =>
  asFixture<EvalCaseReport>({
    name,
    passHatK: runs.every((one) => one.passed),
    expectation: { input: PII },
    runResults: runs.map((one) => ({
      passed: one.passed,
      checks: (one.checks ?? []).map((check) => ({ ...check, reason: PROSE })),
      ...(one.error === undefined ? {} : { error: one.error }),
    })),
    ...more,
  });

const reportOf = (suite: string, cases: readonly EvalCaseReport[]): EvalRunReport =>
  asFixture<EvalRunReport>({
    suite,
    workflow: { name: "refunds", version: "1" },
    cases,
    spend: { totalUsd: 0.25 },
  });

const toolFail = {
  check: "trajectory",
  kind: EvalCheckKind.Tools,
  status: CheckStatus.Failed,
} as const;
const judgeFail = {
  check: "polite-judge",
  kind: EvalCheckKind.Judge,
  status: CheckStatus.Failed,
} as const;
const judgePass = { ...judgeFail, status: CheckStatus.Passed } as const;

describe("#1629: the case verdicts of an eval stage", () => {
  it("count the cases of each suite and tell the failed ones by name, cohort and failed check", () => {
    const [suite] = caseVerdictsOf([
      reportOf("refunds-eval-suite", [
        caseOf("ok", [{ passed: true, checks: [judgePass] }]),
        caseOf(
          "late",
          [
            { passed: true, checks: [judgeFail] },
            { passed: false, checks: [toolFail, judgePass] },
            { passed: false, checks: [toolFail] },
          ],
          { cohorts: ["*", "tier:gold"], isInvariant: true, passHatK: false },
        ),
      ]),
    ]);

    expect(suite).toMatchObject({
      suite: "refunds-eval-suite",
      workflow: "refunds",
      totalCases: 2,
      passedCases: 1,
      spentUsd: 0.25,
    });
    expect(suite?.failedCases).toStrictEqual([
      {
        suite: "refunds-eval-suite",
        workflow: "refunds",
        caseName: "late",
        itemId: "case:refunds-eval-suite/late",
        cohorts: ["*", "tier:gold"],
        isInvariant: true,
        failedChecks: ["trajectory"],
        isIntentDriftSuspected: false,
        nextCommand:
          "npx agboss eval run --suite refunds-eval-suite --report .agboss/eval/refunds-eval-suite.run.json",
      },
    ]);
  });

  it("name a run that could not end by its error code, never its message; a case with no labels has none", () => {
    const [suite] = caseVerdictsOf([
      reportOf("s", [
        caseOf("boom", [{ passed: false, error: { code: "agent.tool-failed", message: PII } }]),
        caseOf("odd", [{ passed: false, error: { code: `bad code ${PII}`, message: "x" } }]),
      ]),
    ]);

    expect(suite?.failedCases.map((one) => one.failedChecks)).toEqual([
      ["error:agent.tool-failed"],
      ["error:unknown"],
    ]);
    expect(suite?.failedCases[0]).toMatchObject({ cohorts: [], isInvariant: false });
    expect(JSON.stringify(suite)).not.toContain(PII);
  });

  it("count a case a budget cut short in neither list", () => {
    const cut = asFixture<EvalCaseReport>({ name: "cut", passHatK: "unknown", runResults: [] });

    const [suite] = caseVerdictsOf([reportOf("s", [cut])]);

    expect(suite).toMatchObject({ totalCases: 1, passedCases: 0, failedCases: [] });
  });

  it("carry the attribution, the judge that is not reliable and the draft ids — never the evidence", () => {
    const [suite] = caseVerdictsOf([
      reportOf("s", [
        caseOf("judged", [{ passed: false, checks: [toolFail, judgePass, judgeFail] }], {
          attribution: { kind: FailureAttribution.JudgeUnreliable },
        }),
        caseOf("drifting", [{ passed: false, checks: [toolFail] }], {
          attribution: asFixture<EvalCaseReport["attribution"]>({
            kind: FailureAttribution.RegressionDetected,
            intentDriftSuspected: {
              intentChangeIds: ["intent-change:refunds/i1"],
              evidence: [{ summary: EVIDENCE }],
            },
          }),
        }),
        caseOf("judged-no-fail", [{ passed: false, checks: [toolFail, judgePass] }], {
          attribution: { kind: FailureAttribution.JudgeUnreliable },
        }),
      ]),
    ]);

    expect(suite?.failedCases[0]).toMatchObject({
      attribution: "judge-unreliable",
      unreliableJudge: "polite-judge",
      isIntentDriftSuspected: false,
    });
    expect(suite?.failedCases[1]).toMatchObject({
      attribution: "RegressionDetected",
      isIntentDriftSuspected: true,
      suspectedDraftIds: ["intent-change:refunds/i1"],
    });
    expect("unreliableJudge" in (suite?.failedCases[1] ?? {})).toBe(false);
    expect("unreliableJudge" in (suite?.failedCases[2] ?? {})).toBe(false);
    expect(JSON.stringify(suite)).not.toContain(EVIDENCE);
    expect(JSON.stringify(suite)).not.toContain(PROSE);
  });
});

describe("#1629: the next command of a failed case", () => {
  const base = { suite: "refunds-eval-suite", isInvariant: false } as const;
  const next = (more: Parameters<typeof caseNextCommandOf>[0]) => caseNextCommandOf(more);

  it("is the one the attribution points at, every value one shell word", () => {
    expect(next({ ...base, attribution: FailureAttribution.JudgeUnreliable })).toBe(
      "npx agboss eval calibrate --report .agboss/eval/refunds-eval-suite.run.json",
    );
    expect(
      next({ ...base, attribution: FailureAttribution.JudgeUnreliable, unreliableJudge: "a b" }),
    ).toBe(
      "npx agboss eval calibrate --judge 'a b' --report .agboss/eval/refunds-eval-suite.run.json",
    );
    expect(next({ ...base, attribution: FailureAttribution.SimulatorInvalid })).toBe(
      "npx agboss eval run --suite refunds-eval-suite --report .agboss/eval/refunds-eval-suite.run.json",
    );
    expect(next({ ...base, attribution: FailureAttribution.SuspectedProviderDrift })).toBe(
      "npx agboss eval run --suite refunds-eval-suite --mode stability",
    );
    expect(next({ ...base, attribution: FailureAttribution.Inconclusive })).toBe(
      "npx agboss eval run --suite refunds-eval-suite --mode stability --runs 5",
    );
    expect(next({ ...base, attribution: FailureAttribution.AgainstRewrittenExpectation })).toBe(
      "npx agboss eval run --suite refunds-eval-suite --report .agboss/eval/refunds-eval-suite.run.json",
    );
    expect(next({ ...base, attribution: FailureAttribution.UnsignedRewrite })).toBe(
      "npx agboss eval triage --report .agboss/eval/refunds-eval-suite.run.json",
    );
    expect(
      next({ ...base, isInvariant: true, attribution: FailureAttribution.UnsignedRewrite }),
    ).toBe("npx agboss eval triage --report .agboss/eval/refunds-eval-suite.run.json");
    expect(next({ ...base })).toBe(
      "npx agboss eval run --suite refunds-eval-suite --report .agboss/eval/refunds-eval-suite.run.json",
    );
  });

  it("for a regression is a triage, the signing of a draft intent when one covers it, no re-signing of an invariant", () => {
    const regression = { ...base, attribution: FailureAttribution.RegressionDetected } as const;
    expect(next(regression)).toBe(
      "npx agboss eval triage --report .agboss/eval/refunds-eval-suite.run.json",
    );
    expect(next({ ...regression, suspectedDraftIds: [] })).toBe(
      "npx agboss eval triage --report .agboss/eval/refunds-eval-suite.run.json",
    );
    expect(next({ ...regression, suspectedDraftIds: ["intent-change:refunds/i1"] })).toBe(
      "npx agboss eval approve --key <your-key> --item intent-change:refunds/i1 # a draft nobody signed: fix the regression or sign the intent first",
    );
    expect(next({ ...regression, isInvariant: true })).toBe(
      "fix the regression: an invariant case is never re-signed",
    );
  });

  it("quotes a suite name that is not one shell word", () => {
    expect(next({ suite: "it's; rm", isInvariant: false })).toBe(
      "npx agboss eval run --suite 'it'\\''s; rm' --report '.agboss/eval/it'\\''s; rm.run.json'",
    );
  });
});

describe("#1629: the problems of a stop", () => {
  it("keep the file and the code; the item and the intent change only for a ledger rule, out of its message", () => {
    expect(
      problemSummaryOf({
        file: "eval/approvals.jsonl",
        code: "eval.intent-scope",
        message:
          "record r-1 rewrites the expectation of case:refunds-eval-suite/late under intent-change:refunds/i1, whose scope names others",
      }),
    ).toEqual({
      file: "eval/approvals.jsonl",
      code: "eval.intent-scope",
      itemId: "case:refunds-eval-suite/late",
      intentId: "intent-change:refunds/i1",
    });
    expect(
      problemSummaryOf({
        file: "l",
        code: "eval.approval-stale",
        message: "suite-policy:refunds-eval-suite changed since record r-2 approved it: x",
      }),
    ).toStrictEqual({
      file: "l",
      code: "eval.approval-stale",
      itemId: "suite-policy:refunds-eval-suite",
    });
  });

  it("never read the message of a rule that is not the ledger's, and print no code that is not one", () => {
    const language = problemSummaryOf({
      file: "src/app.ts",
      code: "workflow.cycle",
      message: `a cycle through case:x/${PII}`,
    });
    const prefixed = problemSummaryOf({
      file: "src/app.ts",
      code: "other.eval.approval-stale",
      message: `mentions case:x/${PII} and intent-change:w/i`,
    });
    const odd = problemSummaryOf({ file: "f", code: `x ${PII}`, message: "m" });

    expect(language).toStrictEqual({ file: "src/app.ts", code: "workflow.cycle" });
    expect(prefixed).toStrictEqual({ file: "src/app.ts", code: "other.eval.approval-stale" });
    expect(odd).toStrictEqual({ file: "f", code: "unknown" });
  });

  it("have no item for a message that names none", () => {
    expect(
      problemsOf([{ file: "l", code: "eval.ledger-malformed", message: "line 3" }]),
    ).toStrictEqual([{ file: "l", code: "eval.ledger-malformed" }]);
  });

  it("point at the commands that settle a ledger finding, and at explain for any other code", () => {
    const k = "<your-key>";
    expect(
      problemNextCommandsOf({ file: "l", code: "eval.approval-stale", itemId: "case:s/c" }),
    ).toEqual([
      "npx agboss eval review --list",
      `npx agboss eval approve --key ${k} --item case:s/c`,
    ]);
    expect(problemNextCommandsOf({ file: "l", code: "eval.approval-unsigned" })).toEqual([
      "npx agboss eval review --list",
    ]);
    expect(problemNextCommandsOf({ file: "l", code: "eval.approval-forked" })).toEqual([
      "npx agboss eval review --list",
    ]);
    expect(
      problemNextCommandsOf({ file: "l", code: "eval.approval-orphaned", itemId: "case:s/c" }),
    ).toEqual([`npx agboss eval deprecate case:s/c --reason <why> --key ${k}`]);
    expect(problemNextCommandsOf({ file: "l", code: "eval.approval-orphaned" })).toEqual([
      "npx agboss explain eval.approval-orphaned",
    ]);
    expect(
      problemNextCommandsOf({ file: "l", code: "eval.intent-required", itemId: "case:s/c" }),
    ).toEqual([
      "npx agboss eval triage --report <run.json>",
      `npx agboss eval approve --key ${k} --item case:s/c --intent <workflow>/<id>`,
    ]);
    expect(problemNextCommandsOf({ file: "l", code: "eval.intent-required" })).toEqual([
      "npx agboss explain eval.intent-required",
    ]);
    expect(
      problemNextCommandsOf({
        file: "l",
        code: "eval.intent-not-approved",
        intentId: "intent-change:w/i",
      }),
    ).toEqual([`npx agboss eval approve --key ${k} --item intent-change:w/i`]);
    expect(
      problemNextCommandsOf({
        file: "l",
        code: "eval.intent-after-record",
        itemId: "intent-change:w/i",
        intentId: "intent-change:w/i",
      }),
    ).toEqual([`npx agboss eval approve --key ${k} --item intent-change:w/i`]);
    expect(
      problemNextCommandsOf({
        file: "l",
        code: "eval.intent-after-record",
        itemId: "case:s/c",
        intentId: "intent-change:w/i",
      }),
    ).toEqual([
      `npx agboss eval approve --key ${k} --item intent-change:w/i`,
      `npx agboss eval approve --key ${k} --item case:s/c`,
    ]);
    expect(
      problemNextCommandsOf({
        file: "l",
        code: "eval.intent-scope",
        itemId: "case:s/c",
        intentId: "intent-change:w/i",
      }),
    ).toEqual([
      `npx agboss eval approve --key ${k} --item intent-change:w/i`,
      `npx agboss eval approve --key ${k} --item case:s/c`,
    ]);
    expect(problemNextCommandsOf({ file: "l", code: "eval.intent-scope" })).toEqual([
      "npx agboss explain eval.intent-scope",
    ]);
    expect(problemNextCommandsOf({ file: "f", code: "workflow.cycle" })).toEqual([
      "npx agboss explain workflow.cycle",
    ]);
  });
});

describe("#1629: the hidden set's finding", () => {
  it("is the code, the suite and the rates, and nothing else the error carries", () => {
    const error = new CliError("quality", "eval.holdout-gap", `gap on HOLDOUT_CASE_ID_994`, {
      details: { suite: "s", gap: 0.4, holdoutMaxGap: 0.1, cases: ["HOLDOUT_CASE_ID_994"] },
    });

    expect(holdoutFindingOf(error)).toEqual({
      code: "eval.holdout-gap",
      suite: "s",
      gap: 0.4,
      holdoutMaxGap: 0.1,
    });
    expect(holdoutFindingOf(new CliError("eval-blocked", "eval.holdout-unavailable", "m"))).toEqual(
      { code: "eval.holdout-unavailable" },
    );
  });

  it("ignores a detail of another type", () => {
    const error = new CliError("quality", "eval.holdout-gap", "m", {
      details: { suite: 3, gap: "0.4", holdoutMaxGap: null },
    });

    expect(holdoutFindingOf(error)).toEqual({ code: "eval.holdout-gap" });
  });
});
