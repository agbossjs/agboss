import type { BudgetListing } from "../app/app-deps.js";
import { attachedBudgetsOf, budgetsOfApplication } from "../budgets/budget-rules.js";
import type { AssembledApplication } from "./assemble.js";

/** The budgets every workflow of the application counts against. */
export const budgetsOf = (assembled: AssembledApplication): BudgetListing => {
  // the child workflows a listed one launches count too: a budget one of them attaches is the application's
  const workflows = assembled.workflows.map((one) => one.graph.type);
  return {
    budgets: budgetsOfApplication({
      budgets: assembled.budgets,
      workflows,
      budgetOverlays: assembled.budgetOverlays,
    }),
    attached: attachedBudgetsOf({ workflows, budgetOverlays: assembled.budgetOverlays }),
    ...(assembled.budgetOverlays === undefined ? {} : { budgetOverlays: assembled.budgetOverlays }),
    applicationName: assembled.name,
  };
};
