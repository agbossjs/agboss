import type { EvalCase } from "../suite/cases.js";
import { usd, type Usd } from "../../units/index.js";
import { caseHashOf } from "./case-hash.js";
import { labelsOf } from "./case-labels.js";
import { runCaseOnce } from "./case-once.js";
import { runTokensOf } from "./case-result.js";
import type { SuiteRunParts } from "./case-run.js";
import type { EvalRunOptions } from "./run-suite.js";
import { caseExpectationOf } from "./expectation.js";
import {
  caseReportOf,
  EvalRunMode,
  EvalStopReason,
  type EvalCaseReport,
  type EvalRunReport,
  type EvalRunResult,
} from "./report.js";

/** The report of the cases of a suite of a workflow: each over its planned runs, and what they spent. */

/** One case over its planned runs; the fast gate stops at the first failed run. */
export async function suiteCaseReport(
  parts: SuiteRunParts,
  written: EvalCase,
  run: { readonly planned: number; readonly onRun?: EvalRunOptions["onRun"] },
): Promise<EvalCaseReport> {
  const results: EvalRunResult[] = [];
  let stopReason: EvalStopReason | undefined;
  for (let number = 1; number <= run.planned; number += 1) {
    if (parts.meter?.isExceeded() === true) {
      stopReason = EvalStopReason.BudgetExceeded;
      break;
    }
    const result = await runCaseOnce(parts, written, number);
    run.onRun?.(written.name, result);
    results.push(result);
    parts.meter?.charge({ usd: result.totalUsd, tokens: runTokensOf(result) });
    // FastGate: a failed run decides pass^k, the runs left would only spend; the stability measurement runs them
    if (!result.passed && parts.mode === EvalRunMode.FastGate) {
      stopReason = EvalStopReason.FastGateFailed;
      break;
    }
  }
  const isMetamorphic = parts.isMetamorphic === true;
  const hash = caseHashOf(written, parts.suite, parts.suite.cascade, isMetamorphic);
  const mask = parts.deps.pii?.observability;
  const expectation = await caseExpectationOf(written, parts.suite, mask, isMetamorphic);
  const reported = caseReportOf(
    {
      name: written.name,
      caseHash: hash,
      planned: run.planned,
      labels: labelsOf(parts.suite, written),
    },
    results,
    stopReason,
  );
  return { ...reported, expectation };
}

/** What the suite's runs spent: the candidate's executions, the judges, both. */
export function spendOfCases(cases: readonly EvalCaseReport[]): EvalRunReport["spend"] {
  const results = cases.flatMap((found) => found.runResults);
  const sumOf = (pick: (result: EvalRunResult) => number): Usd =>
    usd(results.reduce((sum, result) => sum + pick(result), 0));
  return {
    executionUsd: sumOf((result) => result.executionUsd),
    judgeUsd: sumOf((result) => result.judgeUsd),
    totalUsd: sumOf((result) => result.totalUsd),
  };
}
