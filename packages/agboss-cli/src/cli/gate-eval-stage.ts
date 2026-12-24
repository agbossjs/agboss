import type { EvalRunReport } from "@agboss/core/eval";
import { driftOfStage, type SuiteDrift } from "../eval/drift-cli.js";
import type { CommandContext, CommandOutcome } from "./context.js";
import { CliError, EXIT_CODES } from "./errors.js";
import { afterRunRefusalOf } from "./gate-eval-ratchets.js";
import { admittedOf, holdoutRunOf, NO_HOLDOUT, type HoldoutStage } from "./gate-eval-holdout.js";
import { evalPlanOf, type EvalPlan } from "./gate-eval-plan.js";
import { ranOf, runContextOf } from "./gate-eval-run.js";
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

/** The suites of the run's result, read for the summary. */
export const reportsOf = (outcome: CommandOutcome): readonly EvalRunReport[] =>
  (outcome.result as { suites?: readonly EvalRunReport[] } | undefined)?.suites ?? [];

export const skippedOf = (outcome: CommandOutcome): readonly string[] =>
  ((outcome.result as { skipped?: readonly { suite: string }[] } | undefined)?.skipped ?? []).map(
    (one) => one.suite,
  );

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

/** What the policy says of the suites that ran: the run's own failure, the hidden set's, a late refusal, or a pass. */
async function judgedOf(
  context: CommandContext,
  stage: {
    readonly trigger: Trigger;
    readonly policy: GatesPolicy;
    readonly plan: EvalPlan;
    readonly holdout: HoldoutStage;
  },
  outcome: CommandOutcome,
): Promise<EvalStage> {
  const { trigger, policy, plan, holdout } = stage;
  const reports = reportsOf(outcome);
  const kept = {
    // Stryker disable next-line ArrayDeclaration: equivalent: `eval run --all` always gives its warnings (a list, empty when it has none)
    warnings: outcome.warnings ?? [],
    spent: spentOfReports(reports),
    verdicts: caseVerdictsOf(reports),
  };
  const drift = driftOfStage(reports);
  if (outcome.failure !== undefined) return { ...stopOf(outcome.failure), ...kept, drift };
  const hidden = await holdoutRunOf(context, plan, holdout, reports);
  if (hidden !== undefined)
    return { ...stopOf(hidden), ...kept, result: { holdout: holdoutFindingOf(hidden) } };
  // a node no approved case ran live (#867), then a p95 ratchet gone past (#1550)
  const late = await afterRunRefusalOf(runContextOf(context, trigger, plan), {
    trigger,
    policy,
    reports,
  });
  if (late !== undefined) return { ...stopOf(late), ...kept, drift };
  return {
    report: { stage: "eval", status: "passed", exitCode: 0 },
    ...kept,
    summary: summaryOf(plan, outcome, reports),
    drift,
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
    return await judgedOf(context, { trigger, policy, plan, holdout }, outcome);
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
