import { compareEvalRuns, type FoundEvalSuite } from "@agboss/core/internal";
import type {
  CorrelatedProvider,
  EvalRunComparison,
  EvalRunReport,
  EvalTier,
} from "@agboss/core/eval";
import { textOption, type CommandContext, type CommandOutcome } from "../cli/context.js";
import type { CliError } from "../cli/errors.js";
import { writeOutputFile } from "./output-file.js";
import type { CompactBaselineSection } from "./baseline-compact.js";
import {
  type Baseline,
  baselineOf,
  comparisonLines,
  environmentWarningsOf,
  regressionFailure,
} from "./baseline.js";
import {
  askedSaveOf,
  budgetFailure,
  isCutShort,
  savePlanOf,
  writeSavedBaseline,
} from "./baseline-save.js";
import { tierOf } from "./run-options.js";
import { advisoriesOf } from "./baseline-advisory.js";
import { chaosLine } from "./chaos-options.js";
import { printRunTable } from "./run-report.js";
import { replayLinesOf } from "./replay-lines.js";
import { attributedOf } from "./intent-attribution.js";
import { withDrift } from "./drift-cli.js";
import { reportSpinsOf, spinLinesOf, spinPartOf } from "./spin-findings.js";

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

/** The compact section of the baseline a run was compared with; none for a baseline that is a run artifact or no baseline. */
const baselineSectionOf = (baseline: Baseline | undefined): CompactBaselineSection | undefined =>
  baseline?.compact?.section;

/** The run against its baseline, with what the regression is told to be (#866); none without a baseline. */
function comparedOf(
  baseline: Baseline | undefined,
  ran: EvalRunReport,
  correlated: readonly CorrelatedProvider[],
): EvalRunComparison | undefined {
  if (baseline === undefined) return undefined;
  const compared = compareEvalRuns(baseline.report, ran, baseline.file);
  return withDrift(compared, ran, baseline.report, correlated);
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
  tier: EvalTier,
  correlated: readonly CorrelatedProvider[] = [],
): Promise<Settled> {
  const baseline = baselineOf(context, found.name, tier);
  printRunTable(context, ran);
  // a failed run whose trace shows a tool spin (#1525): advice, never a verdict
  const spins = reportSpinsOf(ran);
  spinLinesOf(spins, spins.length).forEach(context.say);
  replayLinesOf(ran).forEach(context.say);
  if (ran.chaos !== undefined) context.say(chaosLine(ran.chaos));
  const comparison = comparedOf(baseline, ran, correlated);
  const compared = comparison === undefined ? ran : { ...ran, baseline: comparison };
  if (comparison !== undefined) comparisonLines(comparison).forEach(context.say);
  // why each failed approved case failed (#1449): a note in the report, never a verdict
  const attributed = await attributedOf(context, compared, baselineSectionOf(baseline), correlated);
  attributed.lines.forEach(context.say);
  const report = attributed.report;
  const regression = comparison === undefined ? undefined : regressionFailure(comparison);
  return {
    report,
    files: await reportsWrittenOf(context, report, targets),
    warnings: [
      ...(baseline === undefined ? [] : environmentWarningsOf(baseline.report, ran)),
      ...(baseline?.compact === undefined
        ? []
        : await advisoriesOf(context, { report: ran, section: baseline.compact.section })),
    ],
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
  const tier = tierOf(context);
  const settled = await settledOf(context, found, ran, targets, tier);
  const saved = await savedOf(context, settled.report, tier);
  // a regression decides (5); a run the limit cut short decides nothing (8)
  const failure =
    settled.regression ??
    (isCutShort(settled.report)
      ? budgetFailure(settled.report, askedSaveOf(context) !== undefined)
      : undefined) ??
    saved.failure;
  const files = [...settled.files, ...saved.files];
  return {
    result: { ...settled.report, ...spinPartOf(reportSpinsOf(settled.report)) },
    ...(files.length === 0 ? {} : { created: files }),
    warnings: [...warnings, ...settled.warnings, ...saved.notes],
    ...(failure === undefined ? {} : { failure }),
  };
}

/** `--save-baseline` of one suite: the baseline written, or why it was not; what is worth saying. */
async function savedOf(
  context: CommandContext,
  report: EvalRunReport,
  tier: EvalTier,
): Promise<{
  readonly failure?: CliError;
  readonly files: readonly string[];
  readonly notes: readonly string[];
}> {
  const asked = askedSaveOf(context);
  if (asked === undefined) return { files: [], notes: [] };
  const plan = await savePlanOf(context, { report, tier, asked });
  const file = writeSavedBaseline(context, plan);
  return {
    ...(plan.failure === undefined ? {} : { failure: plan.failure }),
    files: file === undefined ? [] : [file],
    notes: plan.notes,
  };
}
