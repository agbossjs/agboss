import { loadEvalSuites } from "@agboss/core/internal";
import type { EvalRunReport } from "@agboss/core/eval";
import { driftOfStage, type SuiteDrift } from "../eval/drift-cli.js";
import { runAllOf } from "../eval/run-all.js";
import { loadCliApplication } from "./cli-application.js";
import {
  loadOptions,
  textOption,
  type CommandContext,
  type CommandOutcome,
  type OptionValues,
} from "./context.js";
import { CliError, EXIT_CODES, usageError } from "./errors.js";
import { afterRunRefusalOf } from "./gate-eval-ratchets.js";
import { admittedOf, holdoutRunOf, NO_HOLDOUT, type HoldoutStage } from "./gate-eval-holdout.js";
import { evalPlanOf, type EvalPlan } from "./gate-eval-plan.js";
import { spentOfReports, type StageSpend } from "./gate-stage-spend.js";
import type { GateSuiteEvalVerdict } from "./gate-summary-types.js";
import { caseVerdictsOf, holdoutFindingOf } from "./gate-verdicts.js";
import type { Stop } from "./gate-stop.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";

/**
 * The `eval` stage of `gate run` (#1464, #864, decision 127): after the tests, before the build, the suites the trigger
 * names run on the application with the policy's mode and limits, through the very machinery of `agboss eval run --all`
 * (the Judge Gate, each suite against its own committed baseline, the cohort and Pareto gates, one meter for the limits
 * of the whole stage). What the policy decides, a flag cannot undo: the run is built from the policy alone — no
 * `--no-baseline`, no `--skip-judge-gate`, no `--save-baseline`, no cache a person's terminal may trust — so a gate
 * never accepts less than its policy asks. A regression is exit 5; a limit, a judge or a hidden set that stopped the
 * run, exit 8; everything the approvals find, 7.
 */

/** The options of `gate run` the eval stage shares with `eval run`: where the project is and which profile and base it reads. */
const SHARED_OPTIONS = ["application", "project", "base", "profile"] as const;

/** What the stage reports. */
export interface EvalStage {
  readonly report: {
    readonly stage: string;
    readonly status: "passed" | "failed";
    readonly exitCode: number;
  };
  readonly stop?: Stop;
  readonly warnings: readonly string[];
  /** What ran, for `result.eval`. */
  readonly summary?: EvalSummary;
  /** What each suite's regression is told to be (#866), for `result.drift`: a suspicion at most, never a confirmed drift. */
  readonly drift?: readonly SuiteDrift[];
  /** What the stage's models spent (#726, the period ledger); absent when the stage cannot say, which counts its whole limit. */
  readonly spent?: StageSpend;
  /** Each suite's cases by name, on a pass and on a failure alike (#1629): `result.evalVerdicts`, for the verdict summary. */
  readonly verdicts?: readonly GateSuiteEvalVerdict[];
  /** What a stage adds to `gate run`'s result beside `eval` and `drift` (#726: `modelSwitch`). */
  readonly result?: Readonly<Record<string, unknown>>;
}

/** What the stage ran: the suites and what they cost. */
export interface EvalSummary {
  readonly mode: EvalPlan["mode"];
  readonly suites: readonly string[];
  readonly skipped: readonly string[];
  readonly spentUsd: number;
  readonly limits: { readonly maxSpendUsd?: number; readonly maxTokens: number };
}

/**
 * The options of the run, built from the plan alone — the only values the stage takes from the command line are where
 * the project is. Exported so a test can pin that no flag that weakens a gate is ever in them.
 */
export function evalRunValuesOf(
  context: CommandContext,
  trigger: Trigger,
  plan: EvalPlan,
): OptionValues {
  const shared = Object.fromEntries(
    SHARED_OPTIONS.flatMap((name) => {
      const given = textOption(context.values, name);
      return given === undefined ? [] : [[name, given]];
    }),
  );
  const base = textOption(context.values, "base");
  if (plan.selection === "affected" && base === undefined && trigger === "pull-request")
    throw usageError(
      "gate run",
      "usage.option-missing",
      `gates.${trigger}.eval.suites: affected needs --base <ref>: the baselines of the base branch say what changed, not the ones in a tree under review`,
    );
  return {
    ...shared,
    mode: plan.mode,
    ...(plan.selection === "affected" ? { affected: base ?? "" } : { all: true }),
    ...(plan.maxSpendUsd === undefined ? {} : { "max-spend": String(plan.maxSpendUsd) }),
    "max-tokens": String(plan.maxTokens),
  };
}

/** Every suite the policy names must be a suite of the application: a renamed suite is not one a gate stops running. */
async function checkNamedSuites(
  context: CommandContext,
  application: Parameters<typeof loadEvalSuites>[0],
  named: readonly string[],
  trigger: Trigger,
): Promise<void> {
  const known = new Set(
    (await loadEvalSuites(application, loadOptions(context))).map((one) => one.name),
  );
  const missing = named.filter((name) => !known.has(name));
  if (missing.length > 0)
    throw new CliError(
      "gate",
      "gates.invalid",
      `gates.${trigger}.eval.suites names ${missing.join(", ")}, which the application has no eval suite of`,
    );
}

/** The suites of the run's result, read for the summary. */
export const reportsOf = (outcome: CommandOutcome): readonly EvalRunReport[] =>
  (outcome.result as { suites?: readonly EvalRunReport[] } | undefined)?.suites ?? [];

export const skippedOf = (outcome: CommandOutcome): readonly string[] =>
  ((outcome.result as { skipped?: readonly { suite: string }[] } | undefined)?.skipped ?? []).map(
    (one) => one.suite,
  );

/** The context `eval run --all` runs in: its own command and no verb, the options of the plan. */
export const runContextOf = (
  context: CommandContext,
  trigger: Trigger,
  plan: EvalPlan,
): CommandContext => ({
  ...context,
  command: "eval run",
  positionals: [],
  values: evalRunValuesOf(context, trigger, plan),
});

/** The run, once the plan was admitted; the failure it came to, if any. */
async function ranOf(
  context: CommandContext,
  trigger: Trigger,
  plan: EvalPlan,
): Promise<CommandOutcome> {
  const run = runContextOf(context, trigger, plan);
  const loaded = await loadCliApplication(run);
  const only = typeof plan.selection === "string" ? undefined : plan.selection;
  if (only !== undefined) await checkNamedSuites(run, loaded.application, only, trigger);
  return runAllOf(run, loaded, undefined, {
    trigger: plan.judge,
    only,
    driftMinSamples: plan.driftMinSamples,
    replayTtlMs: plan.replayTtlMs,
  });
}

export const stopOf = (failure: CliError): EvalStage => ({
  report: { stage: "eval", status: "failed", exitCode: EXIT_CODES[failure.kind] },
  stop: { failure, failedStage: "eval" },
  warnings: [],
});

/** An application with no suite named by a gate that asks for the eval is the gate's problem, not a usage error. */
const gateFailureOf = (error: CliError, trigger: Trigger): CliError =>
  error.code === "eval.no-suites"
    ? new CliError(
        "gate",
        "gates.invalid",
        `gates.${trigger} asks for the eval stage and the application has no eval suite to run`,
      )
    : error;

/** What the stage ran, for `result.eval`. */
function summaryOf(
  plan: EvalPlan,
  outcome: CommandOutcome,
  reports: readonly EvalRunReport[],
): EvalSummary {
  return {
    mode: plan.mode,
    suites: reports.map((one) => one.suite),
    skipped: skippedOf(outcome),
    spentUsd: reports.reduce((sum, one) => sum + one.spend.totalUsd, 0),
    limits: {
      ...(plan.maxSpendUsd === undefined ? {} : { maxSpendUsd: plan.maxSpendUsd }),
      maxTokens: plan.maxTokens,
    },
  };
}

/**
 * Runs the stage. Every refusal — a policy that cannot be honoured, a hidden set that is not reachable, a suite that
 * is not there — comes before the first model call; a failure keeps its layer's exit code.
 */
export async function evalStage(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy,
  holdout: HoldoutStage = NO_HOLDOUT,
): Promise<EvalStage> {
  try {
    const plan = evalPlanOf(policy, trigger);
    const refused = await admittedOf(context, plan, holdout);
    if (refused !== undefined) return { ...stopOf(refused), spent: { usd: 0, tokens: 0 } };
    context.say(
      `running the eval: ${typeof plan.selection === "string" ? plan.selection : plan.selection.join(", ")} (${plan.mode})`,
    );
    const outcome = await ranOf(context, trigger, plan);
    // Stryker disable next-line ArrayDeclaration: equivalent: `eval run --all` always gives its warnings (a list, empty when it has none)
    const warnings = outcome.warnings ?? [];
    const reports = reportsOf(outcome);
    const spent = spentOfReports(reports);
    const verdicts = caseVerdictsOf(reports);
    if (outcome.failure !== undefined)
      return {
        ...stopOf(outcome.failure),
        warnings,
        drift: driftOfStage(reports),
        spent,
        verdicts,
      };
    const hidden = await holdoutRunOf(context, plan, holdout, reports);
    if (hidden !== undefined)
      return {
        ...stopOf(hidden),
        warnings,
        spent,
        verdicts,
        result: { holdout: holdoutFindingOf(hidden) },
      };
    // a node no approved case ran live (#867), then a p95 ratchet gone past (#1550)
    const late = await afterRunRefusalOf(runContextOf(context, trigger, plan), {
      trigger,
      policy,
      reports,
    });
    if (late !== undefined)
      return { ...stopOf(late), warnings, drift: driftOfStage(reports), spent, verdicts };
    return {
      report: { stage: "eval", status: "passed", exitCode: 0 },
      warnings,
      summary: summaryOf(plan, outcome, reports),
      drift: driftOfStage(reports),
      spent,
      verdicts,
    };
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return stopOf(gateFailureOf(error, trigger));
  }
}

/** `gate run`'s outcome with what the eval stage ran and said. */
export function withEval(outcome: CommandOutcome, said: EvalStage): CommandOutcome {
  return {
    ...outcome,
    result: {
      ...(outcome.result as object),
      ...(said.summary === undefined ? {} : { eval: said.summary }),
      ...(said.drift === undefined || said.drift.length === 0 ? {} : { drift: said.drift }),
      ...(said.verdicts === undefined || said.verdicts.length === 0
        ? {}
        : { evalVerdicts: said.verdicts }),
      ...said.result,
    },
    warnings: [...(outcome.warnings ?? []), ...said.warnings],
  };
}
