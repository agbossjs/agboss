import { describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { applicationDataOf } from "../../src/describe/describe-data.js";
import { describeAssembledApplication } from "../../src/describe/describe-application.js";
import { runtimeConfigHashOf } from "../../src/manifest/manifest-profile.js";
import { AllowAmbientEffects, AllowInProcessState } from "../../src/components/allowances.js";
import { Budget, BudgetPeriod, BudgetScope, Observer, Workflow } from "../../src/index.js";
import { Ttl, usd, type Usd, days } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import {
  BookTripAction,
  CancelBookingAction,
  ConfirmTripAction,
  TripBookedWorkflowFinish,
  TripNotBookedWorkflowFinish,
  TripWorkflowStart,
} from "../flow/fixtures/compensation-parts.js";
import { onStart, toAction } from "../flow/fixtures/paths.js";
import { StepError } from "../../src/core/error-families/step-errors.js";

/**
 * #1460 AC3 (Decision 90): the allowances of every component of the application are listed by `describe` (text
 * and `--json`) and covered by the runtime config hash — an app-level `@Observer` or `@Budget` too, not only what a
 * step reaches through `deps`. `agboss check` stays quiet: the one place to read them is here.
 */

@AllowInProcessState({ reason: "a memo of the last audit line, rebuilt on restart" })
@Observer()
class MemoObserver {
  onExecutionEnd(): void {
    // audited
  }
}

@AllowAmbientEffects({ reason: "reads its own ceiling from the environment" })
@Budget({ name: "allowances-tenant-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day })
class CeilingBudget {
  maxSpend(): Usd {
    return usd(10);
  }
}

@Workflow({
  name: "allowances-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(TripWorkflowStart)
      .toAction(BookTripAction)
      .toAction(ConfirmTripAction)
      .onError(StepError, toAction(CancelBookingAction).toFinish(TripNotBookedWorkflowFinish))
      .toFinish(TripBookedWorkflowFinish),
  ],
})
class AllowancesWorkflow {}

const make = (observers: readonly (typeof MemoObserver)[], withBudget: boolean) => {
  @Application({
    name: "allowances-application",
    version: "1.0.0",
    workflows: [AllowancesWorkflow],
    observers: [...observers],
    budgets: withBudget ? [...TEST_BUDGETS, CeilingBudget] : TEST_BUDGETS,
  })
  class AllowancesApplication {}
  return applicationOf(AllowancesApplication, { withoutIdempotencyKeys: true });
};

describe("#1460 AC3: describe lists the allowances of every component", () => {
  it("the text: an allowances section with an app-level observer and budget", async () => {
    const lines = describeAssembledApplication(await make([MemoObserver], true));

    expect(lines).toContain("allowances");
    expect(lines).toContain(
      '  CeilingBudget allows ambient-effects: "reads its own ceiling from the environment"',
    );
    expect(lines).toContain(
      '  MemoObserver allows in-process-state: "a memo of the last audit line, rebuilt on restart"',
    );
  });

  it("the JSON: the application carries them, sorted by component", async () => {
    const { allowances } = applicationDataOf(await make([MemoObserver], true));

    expect(allowances).toEqual([
      {
        component: "CeilingBudget",
        kind: "ambient-effects",
        reason: "reads its own ceiling from the environment",
      },
      {
        component: "MemoObserver",
        kind: "in-process-state",
        reason: "a memo of the last audit line, rebuilt on restart",
      },
    ]);
  });

  it("an application that allowed nothing prints no section, and an allowance changes the runtime config hash", async () => {
    const none = await make([], false);
    expect(describeAssembledApplication(none)).not.toContain("allowances");
    expect(applicationDataOf(none).allowances).toEqual([]);
    expect(runtimeConfigHashOf(await make([MemoObserver], false))).not.toBe(
      runtimeConfigHashOf(none),
    );
  });
});
