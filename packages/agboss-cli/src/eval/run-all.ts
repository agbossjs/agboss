import {
  loadEvalSuites,
  runSuiteOn,
  type BuiltApplication,
  type ChaosOptions,
  type FoundEvalSuite,
  type JudgeGateTrigger,
} from "@agboss/core/internal";
import type { Class } from "@agboss/core";
import { compareText } from "../analysis/closure-text.js";
import type { EvalRunReport } from "@agboss/core/eval";
import {
  loadOptions,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import type { CliApplication } from "../cli/cli-application.js";
import { CliError, usageError } from "../cli/errors.js";
import { affectedOptionOf } from "./affected-cli.js";
import { affectedOf } from "./run-affected.js";
import { baselineOf } from "./baseline.js";
import {
  askedSaveOf,
  budgetFailure,
  isCutShort,
  savePlanOf,
  writeSavedBaseline,
  type SavePlan,
} from "./baseline-save.js";
import { COMMAND, concurrencyOf, runOptionsOf, runsOf, tierOf } from "./run-options.js";
import type { Settled } from "./run-settle.js";
import { settledAllOf } from "./run-all-settle.js";
import { reportSpinsOf, spinPartOf } from "./spin-findings.js";
import { gateWarningsOf } from "./judge-gate-cli.js";
import { checkJudgesUnchanged } from "./judge-changed.js";
import { sharedOfRun } from "./replay-cli.js";
import { buildOf, isNodeSuite, nodeRanOf, runningOf } from "./run-shared.js";

/** `agboss eval run --all` (#864): every suite of the application on one build of it, at most `--concurrency` cases at once. */

/** What `--all` cannot be given with, and what it reads differently: a usage error before anything is loaded. */
export function checkAllOptions(context: CommandContext): void {
  const refuse = (option: string, why: string): never => {
    throw usageError(COMMAND, "usage.option-value", `option --${option} ${why}`);
  };
  if (textOption(context.values, "suite") !== undefined)
    refuse(
      affectedOptionOf(context) === undefined ? "all" : "affected",
      "cannot be given with --suite: it chooses among every suite",
    );
  if (textOption(context.values, "baseline") !== undefined)
    refuse(
      "baseline",
      "names one suite's file: with --all every suite is gated against its own baseline in --baseline-dir",
    );
  const save = textOption(context.values, "save-baseline");
  if (save !== undefined && save !== "")
    refuse(
      "save-baseline",
      "names one suite's file: with --all every suite is saved in --baseline-dir, so give the option no value",
    );
}

/**
 * What `gate run`'s eval stage binds the run to (#1464): the trigger the gate was asked for — the Judge Gate's profile and
 * ttl and `--affected`'s whole-run rule follow it, never the environment's guess — and, when the policy names them, the
 * suites to run (every name must be a suite of the application: a stage never runs fewer suites than it names).
 */
export interface GatedRun {
  readonly trigger?: JudgeGateTrigger;
  readonly only?: readonly string[];
  /** The policy's `driftMinSamples` (#866): a floor over each suite's own. */
  readonly driftMinSamples?: number;
  /** The policy's `replayCacheTtl` (#863), in milliseconds: the gate's own line, never a flag; `0`: none. */
  readonly replayTtlMs?: number | undefined;
}

/** The suites `--all` runs, by name; an application with none is an error (a gate that runs nothing is no gate). */
async function allSuitesOf(
  context: CommandContext,
  application: Class,
  only: readonly string[] | undefined,
): Promise<readonly FoundEvalSuite[]> {
  const found = [...(await loadEvalSuites(application, loadOptions(context)))]
    .filter((one) => only === undefined || only.includes(one.name))
    .sort((a, b) => compareText(a.name, b.name));
  if (found.length === 0)
    throw new CliError(
      "usage",
      "eval.no-suites",
      "the application has no eval suites (eval-suites/*.eval-suite.ts): --all runs every one",
    );
  return found;
}

/** The one failure of a run of several suites: a regression first (5), then a run a limit cut short (8), then a baseline that could not be saved. */
function allFailureOf(
  context: CommandContext,
  settled: readonly Settled[],
  saving: CliError | undefined,
): CliError | undefined {
  const regressions = settled.flatMap((one) =>
    one.regression === undefined ? [] : [one.regression],
  );
  if (regressions.length > 0)
    return new CliError(
      "quality",
      "eval.regressed",
      regressions.map((one) => one.message).join("; "),
    );
  const cut = settled.find((one) => isCutShort(one.report));
  if (cut !== undefined)
    return budgetFailure(cut.report, textOption(context.values, "save-baseline") !== undefined);
  return saving;
}

/** `--save-baseline` over several suites: every one is saved, or — when any is no baseline — none. */
async function savedAllOf(
  context: CommandContext,
  settled: readonly Settled[],
): Promise<{
  readonly failure?: CliError;
  readonly files: readonly string[];
  readonly notes: readonly string[];
}> {
  if (askedSaveOf(context) === undefined) return { files: [], notes: [] };
  const tier = tierOf(context);
  const plans: SavePlan[] = [];
  for (const one of settled)
    plans.push(await savePlanOf(context, { report: one.report, tier, asked: "" }));
  const notes = plans.flatMap((one) => one.notes);
  const failure = plans.find((one) => one.failure !== undefined)?.failure;
  if (failure !== undefined) return { failure, files: [], notes };
  return { files: plans.flatMap((one) => writeSavedBaseline(context, one) ?? []), notes };
}

/** Every suite run: one after the other at `--concurrency 1` (the limits then stop the later ones first), at once otherwise, the workers pooled. */
async function ranAllOf(
  suites: readonly FoundEvalSuite[],
  ranOf: (found: FoundEvalSuite) => Promise<EvalRunReport>,
  isSerial: boolean,
): Promise<readonly EvalRunReport[]> {
  if (!isSerial) return Promise.all(suites.map(ranOf));
  const ran: EvalRunReport[] = [];
  for (const found of suites) ran.push(await ranOf(found));
  return ran;
}

/** `eval run --all`: every suite of the application, its app built once, at most `--concurrency` cases at once. */
export async function runAllOf(
  context: CommandContext,
  loaded: CliApplication,
  chaos: ChaosOptions | undefined,
  gated: GatedRun = {},
): Promise<CommandOutcome> {
  const options = runOptionsOf(context, runsOf(context), chaos);
  const concurrency = concurrencyOf(context, chaos);
  const every = await allSuitesOf(context, loaded.application, gated.only);
  const { suites, skipped } = await affectedOf(context, loaded, every, gated.trigger);
  // before the Judge Gate, before any model: a judge that changed since a baseline was measured ends the run at $0 (decision 144.3)
  await checkJudgesUnchanged(context, loaded, suites, tierOf(context));
  for (const found of suites) baselineOf(context, found.name, tierOf(context));
  const shared = await sharedOfRun(context, loaded, suites, { options, concurrency, chaos, gated });
  const built: BuiltApplication | undefined = suites.every(isNodeSuite)
    ? undefined
    : await buildOf(context, loaded.application, chaos);
  const judged: string[] = [];
  try {
    const ranOf = async (found: FoundEvalSuite): Promise<EvalRunReport> => {
      if (built === undefined || isNodeSuite(found))
        return nodeRanOf(context, loaded.application, found, shared);
      judged.push(
        ...(await gateWarningsOf(context, built, found, loaded.application, gated.trigger)),
      );
      return runSuiteOn(built, found.suite, runningOf(options, shared, found));
    };
    const ran = await ranAllOf(suites, ranOf, concurrency === 1);
    const settled = await settledAllOf(context, suites, ran, gated.driftMinSamples);
    const saved = await savedAllOf(context, settled);
    const failure = allFailureOf(context, settled, saved.failure);
    const files = [...settled.flatMap((one) => one.files), ...saved.files];
    return {
      result: {
        suites: settled.map((one) => one.report),
        ...spinPartOf(settled.flatMap((one) => reportSpinsOf(one.report))),
        ...(skipped === undefined ? {} : { skipped }),
      },
      ...(files.length === 0 ? {} : { created: files }),
      warnings: [
        ...(built?.app.warnings ?? []),
        ...judged,
        ...settled.flatMap((one) => one.warnings),
        ...saved.notes,
      ],
      ...(failure === undefined ? {} : { failure }),
    };
  } finally {
    await built?.app.close();
  }
}
