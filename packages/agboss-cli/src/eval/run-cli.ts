import {
  builtForEvalOf,
  compareEvalRuns,
  loadEvalSuites,
  runNodeSuite,
  runSuiteOn,
  evalSuiteOf,
  suiteDirOf,
  type ChaosOptions,
  type FoundEvalSuite,
} from "@agboss/core/internal";
import type { Class } from "@agboss/core";
import { EvalRunMode, type EvalRunReport } from "@agboss/core/eval";
import { loadCliApplication } from "../cli/cli-application.js";
import {
  flagOption,
  loadOptions,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { writeOutputFile } from "./output-file.js";
import {
  baselineOf,
  comparisonLines,
  environmentWarningsOf,
  regressionFailure,
} from "./baseline.js";
import { compactBaselineOf } from "./baseline-compact.js";
import { chaosLine, chaosOf } from "./chaos-options.js";
import { printRunTable } from "./run-report.js";

/**
 * `agboss eval run [--suite <name>] [--runs <k>] [--mode <fast-gate|stability>] [--report <run.json>] [--html <file>] [--baseline
 * <run.json> [--fail-on-regression]] [--chaos <rate> --chaos-seed <n> [--chaos-failures <list>]]
 * [--metamorphic | --no-metamorphic] [--profile <list>]` (#396 PR 2, PR 3, PR 6 — failures injected into its model calls): the
 * application built as `createApp` builds it, the suite run on it — every case up to `--runs` times
 * (#864: the fast gate stops a case at its first failure, `--mode stability` runs them all) — its
 * table printed, each case against the baseline, the artifact written with `--report`, then its HTML
 * report with `--html` (#397 PR 1). The exit code says whether it ran — and, with
 * `--fail-on-regression`, 5 when a case regressed.
 */

const COMMAND = "eval run";

/** `--runs <k>`: a whole number from 1; none without it (the suite's or the mode's k runs). */
function runsOf(context: CommandContext): number | undefined {
  const given = textOption(context.values, "runs");
  if (given === undefined) return undefined;
  const runs = Number(given);
  if (Number.isInteger(runs) && runs >= 1) return runs;
  throw usageError(
    COMMAND,
    "usage.option-value",
    `option --runs needs a whole number from 1, got "${given}"`,
  );
}

/** `--mode <fast-gate|stability>`: the fast gate by default. */
function modeOf(context: CommandContext): EvalRunMode {
  const given = textOption(context.values, "mode");
  if (given === undefined) return EvalRunMode.FastGate;
  const mode = new Map<string, EvalRunMode>(
    Object.values(EvalRunMode).map((known) => [known, known]),
  ).get(given);
  if (mode !== undefined) return mode;
  throw usageError(
    COMMAND,
    "usage.option-value",
    `option --mode needs ${Object.values(EvalRunMode).join(" or ")}, got "${given}"`,
  );
}

/** `--metamorphic` / `--no-metamorphic`: none without either (the mode decides). */
function metamorphicOf(context: CommandContext): boolean | undefined {
  const on = flagOption(context.values, "metamorphic");
  const off = flagOption(context.values, "no-metamorphic");
  if (on && off)
    throw usageError(
      COMMAND,
      "usage.option-value",
      "options --metamorphic and --no-metamorphic cannot be given together",
    );
  if (on) return true;
  return off ? false : undefined;
}

/** The suite `--suite` names — optional when the application has one. */
export function suiteOf(
  context: CommandContext,
  suites: readonly FoundEvalSuite[],
): FoundEvalSuite {
  const given = textOption(context.values, "suite");
  const names = suites.map((found) => found.name).join(", ") || "none";
  if (given === undefined && suites.length === 1 && suites[0] !== undefined) return suites[0];
  const found = suites.find((suite) => suite.name === given);
  if (found !== undefined) return found;
  const what =
    given === undefined
      ? `the application has ${String(suites.length)} eval suites: name one with --suite`
      : `no eval suite named "${given}"`;
  throw new CliError(
    "usage",
    "eval.unknown-suite",
    `${what} — its suites (eval-suites/*.eval-suite.ts): ${names}`,
  );
}

/** The application as `eval run` builds it (storage in memory, one instance per attempt) — with the run's chaos, when it injects some. */
function buildOf(context: CommandContext, application: Class, chaos: ChaosOptions | undefined) {
  return builtForEvalOf(application, {
    ...(chaos === undefined ? {} : { chaos }),
    profile: textOption(context.values, "profile"),
    processEnv: context.io.env,
  });
}

/** The artifact with `--report`, compact baseline with `--save-baseline`, HTML page with `--html`. */
async function writtenOf(context: CommandContext, report: EvalRunReport): Promise<string[]> {
  const path = textOption(context.values, "report");
  if (path !== undefined) {
    writeOutputFile(context, path, `${JSON.stringify(report, null, 2)}\n`);
    context.say(`report → ${path}`);
  }
  const saveBaseline = textOption(context.values, "save-baseline");
  if (saveBaseline !== undefined) {
    writeOutputFile(
      context,
      saveBaseline,
      `${JSON.stringify(compactBaselineOf(report), null, 2)}\n`,
    );
    context.say(`baseline → ${saveBaseline}`);
  }
  // the artifact first: a page too large to write leaves the run's artifact written
  const html = textOption(context.values, "html");
  if (html !== undefined)
    await (await import("./html-report.js")).writeHtmlReport(context, html, report);
  return [path, saveBaseline, html].filter((file) => file !== undefined);
}

/** How the suite runs: k, the mode, the profile for the header, the chaos it was built with, the variants. */
function runOptionsOf(
  context: CommandContext,
  runs: number | undefined,
  chaos: ChaosOptions | undefined,
) {
  const profile = textOption(context.values, "profile");
  const metamorphic = metamorphicOf(context);
  return {
    mode: modeOf(context),
    ...(runs === undefined ? {} : { runs }),
    ...(profile === undefined ? {} : { profile }),
    ...(chaos === undefined ? {} : { chaos }),
    ...(metamorphic === undefined ? {} : { metamorphic }),
  };
}

/** What is done with a run once it ran: the table, the baseline, the files. */
async function finishedOf(
  context: CommandContext,
  found: FoundEvalSuite,
  ran: EvalRunReport,
  warnings: readonly string[],
): Promise<CommandOutcome> {
  const baseline = baselineOf(context, found.name);
  printRunTable(context, ran);
  if (ran.chaos !== undefined) context.say(chaosLine(ran.chaos));
  const comparison =
    baseline === undefined ? undefined : compareEvalRuns(baseline.report, ran, baseline.file);
  const report = comparison === undefined ? ran : { ...ran, baseline: comparison };
  if (comparison !== undefined) comparisonLines(comparison).forEach(context.say);
  const created = await writtenOf(context, report);
  const failure = comparison === undefined ? undefined : regressionFailure(context, comparison);
  return {
    result: report,
    ...(created.length === 0 ? {} : { created }),
    warnings: [
      ...warnings,
      ...(baseline === undefined ? [] : environmentWarningsOf(baseline.report, ran)),
    ],
    ...(failure === undefined ? {} : { failure }),
  };
}

/** A suite of one node (#862) runs the node alone: no application is built, no profile or chaos applies to it. */
async function nodeRunOf(
  context: CommandContext,
  application: Class,
  found: FoundEvalSuite,
  chaos: ChaosOptions | undefined,
): Promise<CommandOutcome> {
  for (const [given, option] of [
    [chaos !== undefined, "--chaos"],
    [textOption(context.values, "profile") !== undefined, "--profile"],
  ] as const)
    if (given)
      throw usageError(
        COMMAND,
        "usage.option-value",
        `option ${option} does not apply to ${found.name}: a suite of one node runs the node alone, on no application`,
      );
  const { mode, runs, metamorphic } = runOptionsOf(context, runsOf(context), undefined);
  const ran = await runNodeSuite(application, found.suite, {
    mode,
    ...(runs === undefined ? {} : { runs }),
    ...(metamorphic === undefined ? {} : { metamorphic }),
    suiteDir: suiteDirOf(found.file),
  });
  return finishedOf(context, found, ran, []);
}

export async function evalRunCommand(context: CommandContext): Promise<CommandOutcome> {
  const chaos = chaosOf(context);
  // every option is read before anything is loaded or built: a usage error costs nothing
  const options = runOptionsOf(context, runsOf(context), chaos);
  const loaded = await loadCliApplication(context);
  const found = suiteOf(context, await loadEvalSuites(loaded.application, loadOptions(context)));
  if (evalSuiteOf(found.suite)?.target !== undefined)
    return nodeRunOf(context, loaded.application, found, chaos);
  baselineOf(context, found.name);
  const built = await buildOf(context, loaded.application, chaos);
  try {
    const ran = await runSuiteOn(built, found.suite, options);
    return await finishedOf(context, found, ran, built.app.warnings);
  } finally {
    await built.app.close();
  }
}
