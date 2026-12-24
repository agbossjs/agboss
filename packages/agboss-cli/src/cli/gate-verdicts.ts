import { FailureAttribution } from "@agboss/core/internal";
import {
  CheckStatus,
  EvalCheckKind,
  type EvalCaseReport,
  type EvalRunReport,
} from "@agboss/core/eval";
import { caseNextCommandOf } from "./gate-next-command.js";
import type {
  GateFailedCaseVerdict,
  GateHoldoutFinding,
  GateSuiteEvalVerdict,
} from "./gate-summary-types.js";
import type { CliError } from "./errors.js";

/** The case verdicts of the eval stage's reports (#1629): each failed case by its names, never by what it said or was asked. */

/** A run error's code as `error:<code>`; a code that is not one prints as `error:unknown`. */
const errorCheckOf = (code: string): string =>
  /^[A-Za-z0-9][\w.:-]*$/u.test(code) ? `error:${code}` : "error:unknown";

/** The failed checks of a case's failed runs, once each, in the order they first failed. */
function failedChecksOf(found: EvalCaseReport): readonly string[] {
  const names = found.runResults
    .filter((run) => !run.passed)
    .flatMap((run) =>
      run.error === undefined
        ? run.checks.filter((one) => one.status === CheckStatus.Failed).map((one) => one.check)
        : [errorCheckOf(run.error.code)],
    );
  return [...new Set(names)];
}

/** The first judge that failed the case: what a `judge-unreliable` attribution points at. */
const failedJudgeOf = (found: EvalCaseReport): string | undefined =>
  found.runResults
    .flatMap((run) => run.checks)
    .find((one) => one.kind === EvalCheckKind.Judge && one.status === CheckStatus.Failed)?.check;

function failedCaseOf(report: EvalRunReport, found: EvalCaseReport): GateFailedCaseVerdict {
  const attribution = found.attribution?.kind;
  const drafts = found.attribution?.intentDriftSuspected?.intentChangeIds;
  const unreliableJudge =
    attribution === FailureAttribution.JudgeUnreliable ? failedJudgeOf(found) : undefined;
  const verdict = {
    suite: report.suite,
    workflow: report.workflow.name,
    caseName: found.name,
    itemId: `case:${report.suite}/${found.name}`,
    cohorts: found.cohorts ?? [],
    isInvariant: found.isInvariant === true,
    failedChecks: failedChecksOf(found),
    ...(unreliableJudge === undefined ? {} : { unreliableJudge }),
    ...(attribution === undefined ? {} : { attribution }),
    isIntentDriftSuspected: drafts !== undefined,
    ...(drafts === undefined ? {} : { suspectedDraftIds: [...drafts] }),
  };
  return { ...verdict, nextCommand: caseNextCommandOf(verdict) };
}

/** Every suite's totals and the cases that failed (a case a budget cut short is in neither count). */
export const caseVerdictsOf = (
  reports: readonly EvalRunReport[],
): readonly GateSuiteEvalVerdict[] =>
  reports.map((report) => ({
    suite: report.suite,
    workflow: report.workflow.name,
    totalCases: report.cases.length,
    passedCases: report.cases.filter((one) => one.passHatK === true).length,
    failedCases: report.cases
      .filter((one) => one.passHatK === false)
      .map((one) => failedCaseOf(report, one)),
    spentUsd: report.spend.totalUsd,
  }));

/** What the hidden set's refusal says: its code and, when it has them, the suite and the rates (numbers) — nothing of a case. */
export function holdoutFindingOf(error: CliError): GateHoldoutFinding {
  const details = error.advice.details ?? {};
  const { suite, gap, holdoutMaxGap } = details;
  return {
    code: error.code,
    ...(typeof suite === "string" ? { suite } : {}),
    ...(typeof gap === "number" ? { gap } : {}),
    ...(typeof holdoutMaxGap === "number" ? { holdoutMaxGap } : {}),
  };
}
