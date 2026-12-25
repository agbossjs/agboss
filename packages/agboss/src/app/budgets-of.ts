import type { ApplicationBudgets } from "../budgets/execution-budgets.js";
import type { BudgetHandler } from "../budgets/budget.js";
import type { Class } from "../components/injection.js";
import { businessClockOf, type Infrastructure } from "../infrastructure/contracts.js";
import type { BudgetListing } from "./app-deps.js";

/** The application's budgets as a workflow runs them: instances from its container, its ledger. */
export const budgetsOf = (
  listing: BudgetListing | undefined,
  container: { readonly get: <T>(token: Class<T>) => T },
  infrastructure: Infrastructure,
): ApplicationBudgets | undefined =>
  listing === undefined
    ? undefined
    : {
        ...listing,
        resolve: (budget) => container.get(budget as Class<BudgetHandler>),
        ledger: infrastructure.costLedger,
        outboundCalls: infrastructure.outboundCalls,
        clock: businessClockOf(infrastructure), // a budget's day and month are the business time (#884)
      };
