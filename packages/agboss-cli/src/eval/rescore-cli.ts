import { join, resolve } from "node:path";
import {
  loadEvalSuites,
  rescoreReport,
  rescorerOf,
  RescoreBudgetExceeded,
  SpendMeter,
  type BuiltApplication,
  type RescoreOutcome,
} from "@agboss/core/internal";
import { EvalTier, type EvalRunReport } from "@agboss/core/eval";
import { loadCliApplication } from "../cli/cli-application.js";
import {
  flagOption,
  loadOptions,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { affectedReasonsOf } from "./affected.js";
import { standingsOf } from "./affected-cli.js";
import { baselineSourceOf } from "./affected-baseline.js";
import { askedSaveOf, savePlanOf, saveFailureOf, writeSavedBaseline } from "./baseline-save.js";
import { triggerOf } from "./judge-gate-cli.js";
import { rescoreStoreOf } from "./replay-dir-store.js";
import { attestedOfRun, replaySessionOf, rescoreTtlOf } from "./replay-cli.js";
import { judgesToRescore } from "./rescore-scope.js";
import { readRunArtifact } from "./run-artifact.js";
import { maxSpendOf, maxTokensOf } from "./run-options.js";
import { buildOf } from "./run-shared.js";
import { rootOf } from "./surfaces-cli.js";

/**
 * `agboss eval rescore-baseline --from-run <run.json> [--from-cache <dir>] [--fill-missing] [--save-baseline [<file>]]
 * [--max-spend <usd>] [--max-tokens <n>]` (#871, decisions 96 and 107): the judges whose surface changed since the baseline was
 * measured score again what they were shown in that run (`judged` of its artifact) — no agent runs. A new verdict comes from
 * the replay cache first (the project's `.agboss/eval-cache/`, or `--from-cache`), by the replay rules of the trigger (a
 * pull request: only an attested cache); one the cache does not have is made by the judge's model only with
 * `--fill-missing`, metered against the limits. Without `--save-baseline` nothing is written.
 */

const COMMAND = "eval rescore-baseline";

/** The cases that did not pass every run after the rescore, or the verdicts it could not give: why there is no new baseline. */
function incompleteOf(outcome: RescoreOutcome, hasModel: boolean): CliError {
  const named = (one: { caseName: string; run: number; judge: string }): string =>
    `${one.judge} on ${one.caseName}#${String(one.run)}`;
  if (outcome.withoutInputs.length > 0)
    return new CliError(
      "eval-blocked",
      "eval.rescore-no-judged",
      `${String(outcome.withoutInputs.length)} run(s) kept no record of what their judges were shown (${outcome.withoutInputs.slice(0, 3).map(named).join(", ")}): run the suite again and keep the report`,
    );
  return new CliError(
    "eval-blocked",
    "eval.rescore-incomplete",
    `${String(outcome.missing.length)} verdict(s) are not in the cache (${outcome.missing.slice(0, 3).map(named).join(", ")})${hasModel ? "" : ": --fill-missing asks the judges' models for them, within --max-spend / --max-tokens"}`,
  );
}

/** The cache the verdicts are looked up in: the project's, or `--from-cache`, by the replay rules of the trigger. */
async function sessionOf(
  context: CommandContext,
  loaded: Awaited<ReturnType<typeof loadCliApplication>>,
  found: Awaited<ReturnType<typeof loadEvalSuites>>[number],
) {
  const root = rootOf(context, loaded.path.file);
  const trigger = triggerOf(context);
  const attested = attestedOfRun(context, root, trigger);
  const ttlMs = rescoreTtlOf(context, root, trigger, attested);
  if (ttlMs <= 0) return undefined;
  const session = await replaySessionOf(context, loaded, [found], { ttlMs, attested });
  const given = textOption(context.values, "from-cache");
  if (given === undefined) return session;
  const store = rescoreStoreOf({
    trigger,
    dir: resolve(context.io.cwd, given),
    own: join(root, ".agboss", "eval-cache"),
    attested: attested.file,
    sessionStore: session.store,
  });
  return { ...session, store };
}

/** The rescore's limits and, with `--fill-missing`, the application the judges' models are reached through. */
async function liveOf(
  context: CommandContext,
  application: Parameters<typeof buildOf>[1],
): Promise<{ readonly built: BuiltApplication; readonly meter: SpendMeter } | undefined> {
  if (!flagOption(context.values, "fill-missing")) return undefined;
  const maxSpendUsd = maxSpendOf(context);
  const maxTokens = maxTokensOf(context);
  return {
    built: await buildOf(context, application, undefined),
    meter: new SpendMeter({
      ...(maxSpendUsd === undefined ? {} : { maxSpendUsd }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
    }),
  };
}

/** What the command says of the rescored report against the one it started from. */
function sayChanges(context: CommandContext, before: EvalRunReport, after: EvalRunReport): number {
  let changed = 0;
  for (const found of after.cases) {
    const was = before.cases.find((one) => one.name === found.name);
    if (was?.passed === found.passed) continue;
    changed += 1;
    context.say(
      `${found.name}: ${String(was?.passed)}/${String(was?.executed)} → ${String(found.passed)}/${String(found.executed)} runs passed`,
    );
  }
  return changed;
}

type Loaded = Awaited<ReturnType<typeof loadCliApplication>>;
type Found = Awaited<ReturnType<typeof loadEvalSuites>>[number];

/** The run artifact `--from-run` names, and the suite of the application it is of. */
async function runOf(context: CommandContext, loaded: Loaded) {
  const reportFile = textOption(context.values, "from-run");
  if (reportFile === undefined)
    throw usageError(
      COMMAND,
      "usage.option-missing",
      "option --from-run <run.json> is needed: what the judges were shown is kept in the run artifact (--from-cache names where their new verdicts are looked up)",
    );
  const report = readRunArtifact(context, reportFile);
  const suites = await loadEvalSuites(loaded.application, loadOptions(context));
  const found = suites.find((one) => one.name === report.suite);
  if (found === undefined)
    throw new CliError(
      "usage",
      "eval.unknown-suite",
      `no eval suite named "${report.suite}" in the application`,
    );
  return { report, found, tier: report.tier ?? EvalTier.Full };
}

/** What the rescore scores again: the judges that changed, as the baseline and the run allow. */
async function judgesOf(
  context: CommandContext,
  loaded: Loaded,
  run: { readonly report: EvalRunReport; readonly found: Found; readonly tier: EvalTier },
): Promise<ReadonlySet<string>> {
  const baseline = baselineSourceOf(context, run.report.suite, run.tier, undefined);
  const now = (await standingsOf(context, loaded, [run.found], run.tier)).get(run.found.name);
  const reasons = now === undefined ? [] : affectedReasonsOf(now, baseline.standing);
  return judgesToRescore(run.report, baseline.standing, reasons);
}

/** The rescore itself: the verdicts from the cache, or the judges' models where allowed; the limit is exit 8. */
async function rescoredOf(
  context: CommandContext,
  loaded: Loaded,
  run: { readonly report: EvalRunReport; readonly found: Found },
  judges: ReadonlySet<string>,
) {
  const live = await liveOf(context, loaded.application);
  try {
    const rescorer = rescorerOf(run.found.suite, {
      application: loaded.application,
      suiteName: run.report.suite,
      replay: await sessionOf(context, loaded, run.found),
      live,
    });
    return { outcome: await rescoreReport(run.report, judges, rescorer), live };
  } catch (error) {
    if (!(error instanceof RescoreBudgetExceeded)) throw error;
    throw new CliError(
      "eval-blocked",
      "eval.budget-exceeded",
      "the limit of the rescore was reached: nothing was saved",
    );
  } finally {
    await live?.built.app.close();
  }
}

export async function evalRescoreBaselineCommand(context: CommandContext): Promise<CommandOutcome> {
  const loaded = await loadCliApplication(context);
  const run = await runOf(context, loaded);
  const judges = await judgesOf(context, loaded, run);
  const { outcome, live } = await rescoredOf(context, loaded, run, judges);
  if (outcome.report === undefined) throw incompleteOf(outcome, live !== undefined);
  const changed = sayChanges(context, run.report, outcome.report);
  context.say(
    `rescored ${String(outcome.rescored)} verdict(s) of ${[...judges].join(", ")}; ${String(changed)} case(s) changed`,
  );
  const failure = saveFailureOf(outcome.report);
  if (failure !== undefined) throw failure;
  const asked = askedSaveOf(context);
  const plan =
    asked === undefined
      ? undefined
      : await savePlanOf(context, { report: outcome.report, tier: run.tier, asked });
  if (plan?.failure !== undefined) throw plan.failure;
  const file = plan === undefined ? undefined : writeSavedBaseline(context, plan);
  return {
    result: {
      suite: run.report.suite,
      judges: [...judges],
      rescored: outcome.rescored,
      changedCases: changed,
      spent: live?.meter.report(),
      ...(file === undefined ? {} : { baseline: file }),
    },
  };
}
