import type { EvalRunReport } from "@agboss/core/eval";
import type { CommandContext } from "./context.js";
import type { EvalPlan } from "./gate-eval-plan.js";

/**
 * The context the hidden run gets: the limits of the stage less what the visible suites spent (they share one meter, whose
 * total each report carries), so the hidden run can never take the stage past its limit.
 */
export function remainingOf(
  context: CommandContext,
  plan: EvalPlan,
  reports: readonly EvalRunReport[],
): CommandContext {
  const spentUsd = Math.max(0, ...reports.map((one) => one.budget?.spentUsd ?? 0));
  const spentTokens = Math.max(0, ...reports.map((one) => one.budget?.spentTokens ?? 0));
  return {
    ...context,
    values: {
      ...context.values,
      mode: plan.mode,
      ...(plan.maxSpendUsd === undefined
        ? {}
        : { "max-spend": String(Math.max(0, plan.maxSpendUsd - spentUsd)) }),
      ...(plan.maxTokens === undefined
        ? {}
        : { "max-tokens": String(Math.max(0, plan.maxTokens - spentTokens)) }),
    },
  };
}
