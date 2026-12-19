import { Application, HealthCheck, HealthCheckResult } from "../../../../../agboss/src/index.js";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";
import { TestWorkflow } from "../../../../../agboss/tests/fixtures/test-workflow/test.workflow.js";
import { TestModelProvider } from "../../../../../agboss/src/testing/test-model-provider.js";
import { seconds } from "../../../../../agboss/src/units/index.js";

/** What the check says, from the process that runs the test: `healthy` (default), `degraded` or `unhealthy`. */
@HealthCheck({ name: "state-health-check", timeout: seconds(2) })
export class StateHealthCheck {
  check(): Promise<HealthCheckResult> {
    const state = process.env.AGBOSS_FIXTURE_HEALTH;
    if (state === "unhealthy")
      return Promise.resolve(HealthCheckResult.unhealthy("the CRM is unreachable"));
    if (state === "degraded")
      return Promise.resolve(HealthCheckResult.degraded("a replica is down"));
    return Promise.resolve(HealthCheckResult.healthy());
  }
}

/** `agboss health` fixture (#1624): one project health check whose answer a test sets. */
@Application({
  modelProvider: TestModelProvider,
  name: "health-fixture-application",
  version: "1.0.0",
  workflows: [TestWorkflow],
  budgets: TEST_BUDGETS,
  healthChecks: [StateHealthCheck],
})
export class HealthFixtureApplication {}
