import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "../budgets/budget.js";
import { usd, type Usd } from "../units/index.js";

/**
 * The budgets a workflow-free test runner lists when the test names none (#995): one per scope,
 * far above what a scripted test spends ($0). A test of a limit declares its own `budgets`.
 */

@Budget({
  name: "test-runner-application-daily-budget",
  scope: BudgetScope.Application,
  period: BudgetPeriod.Day,
})
class TestRunnerApplicationBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1_000_000);
  }
}

@Budget({
  name: "test-runner-tenant-daily-budget",
  scope: BudgetScope.Tenant,
  period: BudgetPeriod.Day,
})
class TestRunnerTenantBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1_000_000);
  }
}

@Budget({ name: "test-runner-execution-budget", scope: BudgetScope.Execution })
class TestRunnerExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1_000_000);
  }
}

/** `@Application({ budgets })` of a test runner that is given none. */
export const TEST_RUNNER_BUDGETS = [
  TestRunnerApplicationBudget,
  TestRunnerTenantBudget,
  TestRunnerExecutionBudget,
];
