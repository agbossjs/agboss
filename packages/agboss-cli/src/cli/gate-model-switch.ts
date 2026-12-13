import { JudgeGateTrigger, loadEvalSuites, type FoundEvalSuite } from "@agboss/core/internal";
import { NOT_ATTESTED } from "../eval/cache-attestation.js";
import { budgetFailureOf } from "../eval/matrix-budget.js";
import { matrixLines } from "../eval/matrix-lines.js";
import { matrixReportOf, type MatrixReport } from "../eval/matrix-report.js";
import { isNodeSuite } from "../eval/run-shared.js";
import {
  executionUsdOf,
  matrixBreachesOf,
  modelSwitchRegressed,
  shadowBreachesOf,
} from "../eval/model-switch-gate.js";
import { buildProfiles, closeProfiles, runMatrix } from "../eval/run-matrix.js";
import { loadCliApplication, type CliApplication } from "./cli-application.js";
import { loadOptions, textOption, type CommandContext, type OptionValues } from "./context.js";
import { CliError } from "./errors.js";
import { MODEL_SWITCH, shadowOf, type SwitchProfiles } from "./gate-model-switch-input.js";
import { evalPlanOf, type EvalPlan } from "./gate-eval-plan.js";
import { stopOf, type EvalStage } from "./gate-eval-stage.js";
import { spentOfReports, type StageSpend } from "./gate-stage-spend.js";
import type { GatesPolicy } from "./gates-policy.js";

/**
 * The eval stage of `gate run model-switch --base-profile <A> --candidate-profile <B> [--shadow-report <file>]` (#726):
 * first, at $0, the candidate's `agboss.shadow-replay` report against `shadow:` (a missing or unusable report is exit 7);
 * then the suites under both profiles through `eval matrix`'s own machinery (#1476) on one meter — the policy's mode,
 * suites and limits, the Judge Gate on each profile, no replay cache (a cached step of the base's model would stand for
 * the candidate's) — and the candidate against the base. A regression is exit 5, a cap that kept a profile from
 * finishing exit 8.
 */

/** The context the matrix runs in: the policy's mode, every suite and the limits — only where the project is comes from the command line. */
function matrixContextOf(context: CommandContext, plan: EvalPlan): CommandContext {
  const values: OptionValues = {
    application: textOption(context.values, "application"),
    mode: plan.mode,
    ...(plan.maxSpendUsd === undefined ? {} : { "max-spend": String(plan.maxSpendUsd) }),
    "max-tokens": String(plan.maxTokens),
  };
  return { ...context, values };
}

/**
 * The suites the switch runs — every suite of a workflow (a suite of one node runs on no profile), or the ones the policy
 * names, each a suite of the application: a renamed suite is not one a gate stops running. `affected` is refused: a
 * switch of model touches every suite whose workflow the model runs, which no diff of the source shows. Chosen before
 * any profile is built.
 */
export async function switchSuitesOf(
  run: CommandContext,
  loaded: CliApplication,
  plan: EvalPlan,
): Promise<readonly FoundEvalSuite[]> {
  if (plan.selection === "affected")
    throw new CliError(
      "gate",
      "gates.invalid",
      "gates.model-switch.eval.suites: affected — a model switch touches every suite its models run, which no diff shows: name the suites, or omit the line for all of them",
    );
  const own = (await loadEvalSuites(loaded.application, loadOptions(run))).filter(
    (found) => !isNodeSuite(found),
  );
  const named = plan.selection === "all" ? own.map((one) => one.name) : plan.selection;
  const missing = named.filter((name) => !own.some((one) => one.name === name));
  if (missing.length > 0)
    throw new CliError(
      "gate",
      "gates.invalid",
      `gates.model-switch.eval.suites names ${missing.join(", ")}, which the application has no eval suite of a workflow of`,
    );
  const chosen = own.filter((one) => named.includes(one.name));
  if (chosen.length === 0)
    throw new CliError(
      "gate",
      "gates.invalid",
      "gates.model-switch.eval selects no eval suite of a workflow: a switch compared on nothing is no gate",
    );
  return chosen;
}

/** What the matrix said, for `result.modelSwitch`. */
interface MatrixOutcome {
  readonly report: MatrixReport;
  readonly stage: EvalStage;
}

type MatrixRan = Awaited<ReturnType<typeof runMatrix>>;

/** What the matrix's one meter counted (a gate always has a limit in tokens, so a meter). */
const spentOfMatrix = (ran: MatrixRan): StageSpend =>
  spentOfReports(ran.runs.flatMap((one) => one.reports));

/** What each profile's executions cost: the base's runs first, the candidate's second. */
function costOf(ran: MatrixRan): { readonly baseUsd: number; readonly candidateUsd: number } {
  const [baseUsd = 0, candidateUsd = 0] = ran.runs.map((one) => executionUsdOf(one.reports));
  return { baseUsd, candidateUsd };
}

/** The matrix's verdict: a cap that cut a profile short (8), the candidate's breaches (5), or a pass. */
function verdictOf(
  context: CommandContext,
  ran: MatrixRan,
  maxCostIncreasePct: number | undefined,
): MatrixOutcome {
  const report = matrixReportOf(ran.runs);
  matrixLines(report).forEach(context.say);
  const warnings = ran.runs.flatMap((one) => one.warnings);
  const spent = spentOfMatrix(ran);
  const cut = budgetFailureOf(ran.budget, ran.runs);
  if (cut !== undefined) return { report, stage: { ...stopOf(cut), warnings, spent } };
  const breaches = matrixBreachesOf(report, costOf(ran), maxCostIncreasePct);
  const stage: EvalStage =
    breaches.length > 0
      ? { ...stopOf(modelSwitchRegressed(breaches)), warnings, spent }
      : { report: { stage: "eval", status: "passed", exitCode: 0 }, warnings, spent };
  return { report, stage };
}

async function matrixOf(
  context: CommandContext,
  policy: GatesPolicy,
  profiles: SwitchProfiles,
  maxCostIncreasePct: number | undefined,
): Promise<MatrixOutcome> {
  const plan = evalPlanOf(policy, MODEL_SWITCH);
  const run = matrixContextOf(context, plan);
  const loaded = await loadCliApplication(run);
  const suites = await switchSuitesOf(run, loaded, plan);
  const builds = await buildProfiles(run, loaded.application, [profiles.base, profiles.candidate]);
  context.say(`running the model switch: ${profiles.base} → ${profiles.candidate} (${plan.mode})`);
  const ran = runMatrix({
    context: run,
    loaded,
    builds,
    suites,
    concurrency: 1,
    trigger: JudgeGateTrigger.PullRequest,
    // Stryker disable next-line ObjectLiteral: equivalent: a replay window that is no number is no window, and nothing replays
    replay: { ttlMs: 0, attested: NOT_ATTESTED },
  });
  // Stryker disable next-line ArrowFunction: closing frees the profiles' in-memory instances; no test of this process sees one left open
  return verdictOf(context, await ran.finally(() => closeProfiles(builds)), maxCostIncreasePct);
}

/** What the stage ran, as `result.modelSwitch`: the profiles, the shadow verdict and the matrix. */
interface ModelSwitchResult {
  readonly base: string;
  readonly candidate: string;
  readonly shadow: { readonly replayed: number; readonly breaches: readonly string[] } | undefined;
  readonly matrix?: MatrixReport;
}

/** The shadow verdict, where `shadow:` asks for one; none where it does not. */
function shadowVerdictOf(
  context: CommandContext,
  policy: GatesPolicy,
  candidate: string,
): ModelSwitchResult["shadow"] {
  const lines = policy.gates?.[MODEL_SWITCH]?.shadow;
  if (lines === undefined) return undefined;
  const report = shadowOf(context, lines, candidate);
  return { replayed: report.replayed, breaches: shadowBreachesOf(report, lines) };
}

const NOTHING = { usd: 0, tokens: 0 };

/**
 * Runs the stage. Every refusal before a model is called is thrown (the caller reports it as the stage's stop, with its
 * layer's exit code); the shadow verdict comes first, at $0.
 */
export async function modelSwitchStage(
  context: CommandContext,
  policy: GatesPolicy,
  profiles: SwitchProfiles,
): Promise<EvalStage> {
  const shadow = shadowVerdictOf(context, policy, profiles.candidate);
  // a verdict that is not there is left out of the result (`undefined` is no JSON)
  const said: ModelSwitchResult = { base: profiles.base, candidate: profiles.candidate, shadow };
  if (shadow !== undefined && shadow.breaches.length > 0)
    return {
      ...stopOf(modelSwitchRegressed(shadow.breaches)),
      spent: NOTHING,
      result: { modelSwitch: said },
    };
  const lines = policy.gates?.[MODEL_SWITCH]?.eval;
  if (lines === undefined)
    return {
      report: { stage: "eval", status: "passed", exitCode: 0 },
      warnings: [],
      spent: NOTHING,
      result: { modelSwitch: said },
    };
  const matrix = await matrixOf(context, policy, profiles, lines.maxCostIncreasePct);
  return { ...matrix.stage, result: { modelSwitch: { ...said, matrix: matrix.report } } };
}
