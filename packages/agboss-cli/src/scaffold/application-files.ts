import type { Names } from "./names.js";
import { render, vars } from "./plan.js";
import type { FileToWrite } from "./write.js";

/** Where `agboss create` puts the application of a project: `src/<project>.application.ts`. */
export const applicationPathOf = (project: Names): string => `src/${project.kebab}.application.ts`;

/**
 * The application of a new project and what it lists (#261, #268 AC8): its budgets, its model
 * provider, its guardrail — every workflow's — and its first workflow, `src/<project>/`.
 */
/** The test of one budget (`src/budgets/<file>.budget.ts`): it limits something. */
const budgetTest = (file: string, pascal: string): FileToWrite => ({
  path: `tests/budgets/${file}.budget.test.ts`,
  content: render("workflow/budget.test.ts.tmpl", { file, pascal }),
});

export const applicationFiles = (project: Names): FileToWrite[] => [
  budgetTest("application-daily", "ApplicationDailyBudget"),
  budgetTest("tenant-daily", "TenantDailyBudget"),
  budgetTest("execution", "ExecutionBudget"),
  {
    path: applicationPathOf(project),
    content: render("workflow/application.ts.tmpl", vars(project)),
  },
  {
    path: "src/budgets/application-daily.budget.ts",
    content: render("workflow/application-daily.budget.ts.tmpl", {}),
  },
  {
    path: "src/budgets/tenant-daily.budget.ts",
    content: render("workflow/tenant-daily.budget.ts.tmpl", {}),
  },
  {
    path: "src/budgets/execution.budget.ts",
    content: render("workflow/execution.budget.ts.tmpl", {}),
  },
  {
    path: "src/guardrails/prompt-injection/prompt-injection.guardrail.ts",
    content: render("workflow/prompt-injection.guardrail.ts.tmpl", {}),
  },
  {
    path: "src/model-providers/openrouter.model-provider.ts",
    content: render("workflow/openrouter.model-provider.ts.tmpl", {}),
  },
];
