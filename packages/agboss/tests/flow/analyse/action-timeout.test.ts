import { describe, expect, it } from "vitest";
import { checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Workflow, type WorkflowDefaults } from "../../../src/index.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { onStart } from "../fixtures/paths.js";
import { DraftKitWorkflowFinish, SecondKitWorkflowStart } from "../fixtures/kit.fixture.js";
import { OfferDraftDto } from "../fixtures/dtos.js";

/**
 * #1462, decision 83: an action's timeout comes from the action, its workflow's
 * `defaults.actions.timeout` or its application's — no built-in value: `[limits.timeout-required]`
 * names the action and both places; a value that is no duration above 0 up to 24 hours is
 * `[limits.timeout-invalid]`.
 */

let count = 0;
function actionWith(timeout: unknown): abstract new () => unknown {
  count += 1;
  @Action({
    name: `timed-${String(count)}-action`,
    description: "Does something",
    effect: "read-only",
    input: { draft: OfferDraftDto },
    ...(timeout === undefined ? {} : { timeout: timeout as never }),
  })
  class TimedAction {
    execute(): void {
      /* nothing */
    }
  }
  return TimedAction;
}

function check(
  action: abstract new () => unknown,
  defaults?: WorkflowDefaults,
  application?: WorkflowDefaults,
) {
  count += 1;
  @Workflow({
    name: `timed-${String(count)}-workflow`,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: days(90),
    flow: [
      onStart(SecondKitWorkflowStart)
        .toAction(action as never)
        .toFinish(DraftKitWorkflowFinish),
    ],
    ...(defaults === undefined ? {} : { defaults }),
  })
  class TimedWorkflow {}
  return checkWorkflow(TimedWorkflow, {
    ...(application === undefined ? {} : { applicationDefaults: application }),
  }).errors.filter(({ code }) => code.startsWith("limits.timeout"));
}

describe("#1462: [limits.timeout-required]", () => {
  it("an action with no timeout and no default names the action and both places of the cascade", () => {
    const [found, ...rest] = check(actionWith(undefined));

    expect(rest).toEqual([]);
    expect(found?.code).toBe("limits.timeout-required");
    expect(found?.message).toMatch(/timed-\d+-action \(@Action\) has no timeout/);
    expect(found?.message).toContain("@Workflow({ defaults: { actions: { timeout:");
    expect(found?.message).toContain("@Application({ defaults: { actions: { timeout:");
  });

  it("its own timeout, its workflow's default and its application's each satisfy it", () => {
    expect(check(actionWith(seconds(5)))).toEqual([]);
    expect(check(actionWith(undefined), { actions: { timeout: seconds(5) } })).toEqual([]);
    expect(check(actionWith(undefined), undefined, { actions: { timeout: seconds(5) } })).toEqual(
      [],
    );
  });
});

describe("#1462: [limits.timeout-invalid]", () => {
  it.each([
    ["0", 0],
    ["a negative number", -1],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["above 24 hours", hours(25)],
  ])("an action's own timeout of %s is refused", (_kind, value) => {
    const found = check(actionWith(value));

    expect(found.map(({ code }) => code)).toEqual(["limits.timeout-invalid"]);
  });

  it("a default of the same kind is refused once, naming the default", () => {
    const found = check(actionWith(seconds(5)), { actions: { timeout: 0 as never } });

    expect(found.map(({ code }) => code)).toEqual(["limits.timeout-invalid"]);
    expect(found[0]?.message).toContain("defaults.actions.timeout");
  });
});
