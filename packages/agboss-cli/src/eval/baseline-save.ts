import type { EvalRunReport } from "@agboss/core/eval";
import { EvalBudgetLimit, EvalStopReason } from "@agboss/core/eval";
import { textOption, type CommandContext } from "../cli/context.js";
import { CliError } from "../cli/errors.js";
import { defaultBaselinePathOf } from "./baseline.js";
import { compactBaselineOf } from "./baseline-compact.js";
import { writeOutputFile } from "./output-file.js";

/** What `--save-baseline` writes, and when it refuses (#864). */

/** Whether a limit ended the run with runs still to do: what the run measured is then not the whole. */
export const isCutShort = (report: EvalRunReport): boolean =>
  report.cases.some((found) => found.stopReason === EvalStopReason.BudgetExceeded);

/** `eval.budget-exceeded` (exit 8): the limit that stopped the run and how much of it ran. */
export function budgetFailure(report: EvalRunReport, isSaving: boolean): CliError {
  const { budget, summary } = report;
  const limit =
    budget?.exceeded === EvalBudgetLimit.Tokens
      ? `--max-tokens ${String(budget.maxTokens)} (${String(budget.spentTokens)} spent)`
      : `--max-spend $${String(budget?.maxSpendUsd)} ($${(budget?.spentUsd ?? 0).toFixed(4)} spent)`;
  const saved = isSaving ? ": no baseline was saved" : "";
  return new CliError(
    "blocked",
    "eval.budget-exceeded",
    `${limit} was reached: ${String(summary.executedRuns)} of ${String(summary.plannedRuns)} runs ran, ${String(summary.skippedRuns)} were skipped${saved}`,
  );
}

/** A run with a case that did not pass every planned run is no baseline: `eval.baseline-broken` (exit 5). */
function brokenFailure(report: EvalRunReport): CliError | undefined {
  const broken = report.cases.filter((found) => found.passHatK !== true).map((found) => found.name);
  if (broken.length === 0) return undefined;
  return new CliError(
    "quality",
    "eval.baseline-broken",
    `no baseline was saved: ${String(broken.length)} case${broken.length === 1 ? "" : "s"} did not pass every run — ${broken.join(", ")}`,
  );
}

/** Why a run is no baseline: a limit cut it short, or a case did not pass every run; none = it may be saved. */
export function saveFailureOf(report: EvalRunReport): CliError | undefined {
  return isCutShort(report) ? budgetFailure(report, true) : brokenFailure(report);
}

/** Writes the run as the suite's baseline: `asked` is the file given, the empty text for the suite's own place. */
export function writeBaseline(
  context: CommandContext,
  suite: string,
  report: EvalRunReport,
  asked: string,
): string {
  const file = asked === "" ? defaultBaselinePathOf(context, suite) : asked;
  writeOutputFile(context, file, `${JSON.stringify(compactBaselineOf(report), null, 2)}\n`);
  context.say(`baseline → ${file}`);
  return file;
}

/**
 * `--save-baseline` (#864): what the run measured, written as the suite's baseline — unless it was cut
 * short by a limit or has a failing case, so a broken run never overwrites one. The failure, or the
 * file written.
 */
export function savedBaselineOf(
  context: CommandContext,
  suite: string,
  report: EvalRunReport,
): { readonly failure?: CliError; readonly file?: string } {
  const asked = textOption(context.values, "save-baseline");
  if (asked === undefined) return {};
  const failure = saveFailureOf(report);
  if (failure !== undefined) return { failure };
  return { file: writeBaseline(context, suite, report, asked) };
}
