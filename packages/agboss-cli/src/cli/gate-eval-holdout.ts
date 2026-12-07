import type { EvalRunReport } from "@agboss/core/eval";
import type { CommandContext } from "./context.js";
import { CliError } from "./errors.js";
import type { EvalPlan, HoldoutAsk } from "./gate-eval-plan.js";
import { remainingOf } from "./gate-eval-remaining.js";

/**
 * The seam for the hidden holdout set in the `eval` stage of `gate run` (#1468, decision 127). The custody — the
 * store, the signed query counter, the burn log, the month's budget, the protected-ref predicate, the gap against
 * `holdoutMaxGap` — is #1468's; the stage only asks, in two steps, and fails closed on every answer it does not get:
 * `admit` before any model is called (a gate that cannot run its hidden set must not spend a cent first) and `run` after
 * the visible suites passed.
 */
export interface HoldoutStage {
  /** Undefined = the hidden set may be used here; else the refusal (`eval.holdout-unavailable`, exit 8). */
  readonly admit: (
    context: CommandContext,
    ask: HoldoutAsk,
  ) => CliError | undefined | Promise<CliError | undefined>;
  /** After the visible suites passed: the hidden run and its gap (`eval.holdout-gap`, exit 5; any refusal, exit 8). */
  readonly run: (
    context: CommandContext,
    ask: HoldoutAsk,
    visible: readonly EvalRunReport[],
  ) => CliError | undefined | Promise<CliError | undefined>;
}

/** What a version without the holdout store says: no hidden set is reachable, so a gate that asks for one stops. */
export const holdoutUnavailable = (ask: HoldoutAsk): CliError =>
  new CliError(
    "eval-blocked",
    "eval.holdout-unavailable",
    `gates.${ask.trigger}.eval asks for the holdout set (${ask.isRun ? "holdout: true" : "holdoutMaxAge"}) and no holdout store is wired into this gate: it is not run without one`,
  );

/** The stage's default: nothing is reachable. */
export const NO_HOLDOUT: HoldoutStage = {
  admit: (_context, ask) => holdoutUnavailable(ask),
  run: (_context, ask) => holdoutUnavailable(ask),
};

/** The refusal of the hidden set's part, where the plan asks for one, before any model is called. */
export async function admittedOf(
  context: CommandContext,
  plan: EvalPlan,
  holdout: HoldoutStage,
): Promise<CliError | undefined> {
  return plan.holdout === undefined ? undefined : holdout.admit(context, plan.holdout);
}

/** The hidden set's run, where the plan asks for one, after the visible suites passed. */
export async function holdoutRunOf(
  context: CommandContext,
  plan: EvalPlan,
  holdout: HoldoutStage,
  reports: readonly EvalRunReport[],
): Promise<CliError | undefined> {
  return plan.holdout === undefined
    ? undefined
    : holdout.run(remainingOf(context, plan, reports), plan.holdout, reports);
}
