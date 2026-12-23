import { describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { allowancesOf, AllowInProcessState } from "../../src/components/allowances.js";
import { describeAssembledApplication } from "../../src/describe/describe-application.js";
import { describeServices } from "../../src/describe/describe-workflow.js";
import { workflowSnapshotOf } from "../../src/describe/snapshot.js";
import { Injectable } from "../../src/components/decorators.js";
import { Action } from "../../src/flow/decorators/action.js";
import { Workflow } from "../../src/flow/decorators/workflow.js";
import { Ttl } from "../../src/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import {
  TripNotBookedWorkflowFinish,
  TripRequestDto,
  TripWorkflowStart,
} from "../flow/fixtures/compensation-parts.js";
import { onStart } from "../flow/fixtures/paths.js";
import { seconds, days } from "../../src/units/index.js";

/**
 * #1460 AC3 (decision 79): `@AllowInProcessState({ reason })` is recorded in the one allowance list,
 * printed by `describe` and `describe --json`, and covered by `configHash`.
 */

/** A code step that does its work for its side effect only. */
class SideEffect {
  async execute(): Promise<void> {
    await Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "memo-action",
  description: "Looks a trip up, with a per-instance memo",
  effect: "read-only",
  input: { request: TripRequestDto },
  output: TripRequestDto,
})
class MemoAction extends SideEffect {}

@Workflow({
  defaults: { actions: { timeout: seconds(30) } },
  name: "memo-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(TripWorkflowStart).toAction(MemoAction).toFinish(TripNotBookedWorkflowFinish)],
})
class MemoWorkflow {}

@AllowInProcessState({ reason: "a memo of a pure lookup" })
@Injectable()
class MemoService {
  lookup(): string {
    return "trip";
  }
}

@Action({
  timeout: seconds(30),
  name: "lookup-action",
  description: "Looks a trip up through a memoising service",
  effect: "read-only",
  deps: [MemoService],
  input: { request: TripRequestDto },
  output: TripRequestDto,
})
class LookupAction extends SideEffect {}

@Workflow({
  defaults: { actions: { timeout: seconds(30) } },
  name: "lookup-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(TripWorkflowStart).toAction(LookupAction).toFinish(TripNotBookedWorkflowFinish)],
})
class LookupWorkflow {}

@Application({
  name: "memo-application",
  version: "1.0.0",
  workflows: [MemoWorkflow],
  budgets: TEST_BUDGETS,
})
class MemoApplication {}

@Application({
  name: "lookup-application",
  version: "1.0.0",
  workflows: [LookupWorkflow],
  services: [MemoService],
  budgets: TEST_BUDGETS,
})
class LookupApplication {}

const assembled = await applicationOf(MemoApplication, { withoutIdempotencyKeys: true });
const [memo] = assembled.workflows;
if (memo === undefined) throw new TypeError("the application lists one workflow");

describe("#1460 AC3: @AllowInProcessState is a reviewed fact of the build", () => {
  it("records its reason in the one allowance list; the reason is required and not blank", () => {
    class Other {
      readonly id = 1;
    }
    expect(() => AllowInProcessState({ reason: " " })(Other)).toThrow(/needs a reason/);
    expect(() => AllowInProcessState({} as never)(Other)).toThrow(/needs a reason/);
    expect(allowancesOf(Other)).toEqual([]);
    expect(AllowInProcessState({ reason: "a memo" })(Other)).toBe(Other);
    expect(allowancesOf(Other)).toEqual([{ kind: "in-process-state", reason: "a memo" }]);
  });

  it("is printed by describe and describe --json, and changes the configHash when added", () => {
    const before = workflowSnapshotOf(memo, describeServices);
    const linesBefore = describeAssembledApplication(assembled);
    expect(before.effects).toEqual([{ name: "memo-action", kind: "action", effect: "read-only" }]);
    expect(linesBefore).toContain("  memo-action: read-only");

    AllowInProcessState({ reason: "a per-instance memo of a pure lookup" })(MemoAction);

    const after = workflowSnapshotOf(memo, describeServices);
    expect(after.effects).toEqual([
      {
        name: "memo-action",
        kind: "action",
        effect: "read-only",
        allowances: [{ kind: "in-process-state", reason: "a per-instance memo of a pure lookup" }],
      },
    ]);
    expect(describeAssembledApplication(assembled)).toContain(
      '  memo-action: read-only [allows in-process-state: "a per-instance memo of a pure lookup"]',
    );
    expect(after.configHash).not.toBe(before.configHash);
  });

  it("a service that says nothing but allowed state is listed too: an allowance is never silent", async () => {
    const lookup = await applicationOf(LookupApplication, { withoutIdempotencyKeys: true });
    const [workflow] = lookup.workflows;
    if (workflow === undefined) throw new TypeError("the application lists one workflow");

    expect(workflowSnapshotOf(workflow, describeServices).effects).toEqual([
      { name: "lookup-action", kind: "action", effect: "read-only" },
      {
        name: "MemoService",
        kind: "service",
        allowances: [{ kind: "in-process-state", reason: "a memo of a pure lookup" }],
      },
    ]);
  });
});
