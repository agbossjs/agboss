import { compareEvalRuns, type FoundEvalSuite } from "@agboss/core/internal";
import type { EvalRunReport } from "@agboss/core/eval";
import { textOption, type CommandContext, type CommandOutcome } from "../cli/context.js";
import type { CliError } from "../cli/errors.js";
import { writeOutputFile } from "./output-file.js";
import {
  baselineOf,
  comparisonLines,
  environmentWarningsOf,
  regressionFailure,
} from "./baseline.js";
import { budgetFailure, isCutShort, savedBaselineOf } from "./baseline-save.js";
import { chaosLine } from "./chaos-options.js";
import { printRunTable } from "./run-report.js";

/** What is done with a suite's run once it ran (#396, #864): its table, the baseline's verdicts, the files. */

/** Where a suite's files go: the paths `--report` and `--html` name, and `--save-baseline`'s file. */
export interface Targets {
  readonly report?: string | undefined;
  readonly html?: string | undefined;
}

/** The artifact with `--report` and the HTML page with `--html`; the files written. */
async function reportsWrittenOf(
  context: CommandContext,
  report: EvalRunReport,
  targets: Targets,
): Promise<string[]> {
  const { report: path, html } = targets;
  if (path !== undefined) {
    writeOutputFile(context, path, `${JSON.stringify(report, null, 2)}\n`);
    context.say(`report → ${path}`);
  }
  // the artifact first: a page too large to write leaves the run's artifact written
  if (html !== undefined)
    await (await import("./html-report.js")).writeHtmlReport(context, html, report);
  return [path, html].filter((file) => file !== undefined);
}

/** One suite's run once it was judged: its report with the baseline's verdicts, and what it says of the run. */
export interface Settled {
  readonly report: EvalRunReport;
  readonly files: readonly string[];
  readonly warnings: readonly string[];
  /** A case regressed against the baseline (5). */
  readonly regression?: CliError;
}

/** What is done with a run once it ran, short of saving it: the table, the baseline's verdicts, the files. */
export async function settledOf(
  context: CommandContext,
  found: FoundEvalSuite,
  ran: EvalRunReport,
  targets: Targets,
): Promise<Settled> {
  const baseline = baselineOf(context, found.name);
  printRunTable(context, ran);
  if (ran.chaos !== undefined) context.say(chaosLine(ran.chaos));
  const comparison =
    baseline === undefined ? undefined : compareEvalRuns(baseline.report, ran, baseline.file);
  const report = comparison === undefined ? ran : { ...ran, baseline: comparison };
  if (comparison !== undefined) comparisonLines(comparison).forEach(context.say);
  const regression = comparison === undefined ? undefined : regressionFailure(comparison);
  return {
    report,
    files: await reportsWrittenOf(context, report, targets),
    warnings: baseline === undefined ? [] : environmentWarningsOf(baseline.report, ran),
    ...(regression === undefined ? {} : { regression }),
  };
}

/** What is done with a run once it ran: the table, the baseline, the files. */
export async function finishedOf(
  context: CommandContext,
  found: FoundEvalSuite,
  ran: EvalRunReport,
  warnings: readonly string[],
): Promise<CommandOutcome> {
  const targets = {
    report: textOption(context.values, "report"),
    html: textOption(context.values, "html"),
  };
  const settled = await settledOf(context, found, ran, targets);
  const saved = savedBaselineOf(context, found.name, settled.report);
  // a regression decides (5); a run the limit cut short decides nothing (8)
  const failure =
    settled.regression ??
    (isCutShort(settled.report)
      ? budgetFailure(settled.report, textOption(context.values, "save-baseline") !== undefined)
      : undefined) ??
    saved.failure;
  const files = [...settled.files, ...(saved.file === undefined ? [] : [saved.file])];
  return {
    result: settled.report,
    ...(files.length === 0 ? {} : { created: files }),
    warnings: [...warnings, ...settled.warnings],
    ...(failure === undefined ? {} : { failure }),
  };
}
