import type { CommandContext } from "./context.js";
import { CliError } from "./errors.js";
import { evalStage, type AttestedEvalStage } from "./gate-cache-attest.js";
import type { HoldoutStage } from "./gate-eval-holdout.js";
import { asksEval } from "./gate-eval-plan.js";
import { stopOf } from "./gate-eval-stage.js";
import { MODEL_SWITCH, switchProfilesOf } from "./gate-model-switch-input.js";
import { modelSwitchStage } from "./gate-model-switch.js";
import { periodBudgeted } from "./gate-period-budget.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";

/**
 * The eval stage of `gate run` as #726 runs it: the `model-switch` gate's own stage (the shadow verdict and the matrix of
 * two profiles) or the trigger's eval, either under the period limits of the policy — the ledger read, the stage's limits
 * clamped to what the period has left, its spend settled after. A stage that calls no model (a model-switch gate with
 * only a shadow verdict) reads no ledger.
 */

/** Whether the trigger has an eval stage: its `eval:` lines, or — on `model-switch` — its shadow verdict too. */
export const asksGatedEval = (policy: GatesPolicy, trigger: Trigger): boolean =>
  asksEval(policy, trigger) ||
  (trigger === MODEL_SWITCH && policy.gates?.[MODEL_SWITCH]?.shadow !== undefined);

export async function gatedEvalStage(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy,
  holdout: HoldoutStage,
): Promise<AttestedEvalStage> {
  try {
    const profiles = switchProfilesOf(context, trigger);
    const stage = (clamped: GatesPolicy): Promise<AttestedEvalStage> =>
      profiles === undefined
        ? evalStage(context, trigger, clamped, holdout)
        : modelSwitchStage(context, clamped, profiles);
    return asksEval(policy, trigger)
      ? await periodBudgeted(context, trigger, policy, stage)
      : await stage(policy);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return stopOf(error);
  }
}
