import { BudgetScope } from "../budgets/budget.js";
import type { ExecutionBudgetRecord } from "../budgets/execution-budgets.js";
import type { ExecutionContextValues } from "../flow/context/context-values.js";
import type { ForkRun } from "./fork-run.js";

/** The execution budgets a call brings with it, beside those its application declares: each only lowers them. */

/** The built-in execution budget a trusted mesh caller's claim sets (#398 PR 2). */
export const CALLER_BUDGET = "caller-budget";

/**
 * The budget a trusted mesh caller's remaining budget sets (#398 PR 2): an execution budget
 * `caller-budget` of that amount — the receiver only lowers its own limits; exceeding it is
 * `LimitError.Budget` (`budget: "caller-budget"`).
 */
export function callerBudgetsOf(
  contexts: ExecutionContextValues,
  executionId: string,
): readonly ExecutionBudgetRecord[] {
  const claimed = contexts.mesh?.trusted?.budget;
  const claimedTokens = contexts.mesh?.trusted?.budgetTokens;
  if (claimed === undefined && claimedTokens === undefined) return [];
  const record = {
    budget: { name: CALLER_BUDGET },
    scope: BudgetScope.Execution,
    key: executionId,
    ...(claimed === undefined ? {} : { maxSpend: claimed }),
    ...(claimedTokens === undefined ? {} : { maxTokens: claimedTokens }),
  };
  return [record];
}

/** The execution budget the cap of a fork sets (#1621). */
export const FORK_BUDGET = "fork-budget";

/** The budget of a fork's own cap (`maxSpendUsd`, `maxTokens`): it only lowers what the application allows. */
export function forkBudgetsOf(
  fork: ForkRun | undefined,
  executionId: string,
): readonly ExecutionBudgetRecord[] {
  const { maxSpendUsd, maxTokens } = fork?.cap ?? {};
  if (maxSpendUsd === undefined && maxTokens === undefined) return [];
  return [
    {
      budget: { name: FORK_BUDGET },
      scope: BudgetScope.Execution,
      key: executionId,
      ...(maxSpendUsd === undefined ? {} : { maxSpend: maxSpendUsd }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
    },
  ];
}
