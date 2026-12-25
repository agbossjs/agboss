import { BudgetScope } from "../budgets/budget.js";
import type { ExecutionBudgetRecord } from "../budgets/budget-check.js";
import type { ExperimentRecord, ExperimentVariantRecord } from "./record.js";
import { CONTROL, ExperimentMode } from "./types.js";

/** The account in the cost ledger each variant of a split is charged to (#1665), beside the budgets of the application. */
export const EXPERIMENT_BUDGET = "experiment-variant";

/** The variant a root was sent to, as its queue row says it. */
interface Assigned {
  readonly experimentId?: string | undefined;
  readonly variantId?: string | undefined;
}

/** The account of a variant. */
export const variantAccount = (experimentId: string, variantId: string): ExecutionBudgetRecord => ({
  budget: { name: EXPERIMENT_BUDGET },
  scope: BudgetScope.Execution,
  key: `experiment:${experimentId}:${variantId}`,
});

/**
 * The account of the variant a root runs for: a budget without a limit, kept with the execution like any other, so every pass of the
 * tree and every queued child charges it the moment money is spent, on whatever instance. It stops no run: the monitor reads it and
 * aborts the variant. None for control and for a root of no experiment.
 */
export function variantAccountOf({
  experimentId,
  variantId,
}: Assigned): ExecutionBudgetRecord | undefined {
  if (experimentId === undefined || variantId === undefined || variantId === CONTROL)
    return undefined;
  return variantAccount(experimentId, variantId);
}

/** What a variant may spend: the lower of its own cap and the experiment's; `undefined` = as much as it does. */
export function capOf(
  { guardrails }: Pick<ExperimentRecord, "guardrails">,
  { maxSpendUsd }: Pick<ExperimentVariantRecord, "maxSpendUsd">,
): number | undefined {
  const caps = [maxSpendUsd, guardrails?.maxSpendUsdPerVariant].filter((cap) => cap !== undefined);
  return caps.length === 0 ? undefined : Math.min(...caps);
}

/** The cap the monitor holds: a split's; a shadow's is held by its own budget. */
export const spendCapOf = (
  record: Pick<ExperimentRecord, "mode" | "guardrails">,
  variant: Pick<ExperimentVariantRecord, "maxSpendUsd">,
): number | undefined =>
  record.mode === ExperimentMode.ShadowMirror ? undefined : capOf(record, variant);
