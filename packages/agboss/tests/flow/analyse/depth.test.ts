import { describe, expect, it } from "vitest";
import { checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import type { PathBuilder } from "../../../src/flow/path-builder.js";
import {
  DraftKitWorkflowFinish,
  EditKitAgent,
  SecondKitWorkflowStart,
} from "../fixtures/kit.fixture.js";
import { onStart, toAction } from "../fixtures/paths.js";
import { Ttl } from "../../../src/index.js";
import { seconds, days } from "../../../src/units/index.js";

/** `[flow.path-too-deep]` (#272 AC10): a warning past 4 levels, an error where `gates.yaml` promotes warnings. */

class DeliveryError extends Error {}

@Action({
  timeout: seconds(30),
  name: "deep-1-action",
  description: "Level 1",
  effect: "read-only",
})
class Deep1Action {
  async execute(): Promise<void> {
    await Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "deep-2-action",
  description: "Level 2",
  effect: "read-only",
})
class Deep2Action {
  async execute(): Promise<void> {
    await Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "deep-3-action",
  description: "Level 3",
  effect: "read-only",
})
class Deep3Action {
  async execute(): Promise<void> {
    await Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "deep-4-action",
  description: "Level 4",
  effect: "read-only",
})
class Deep4Action {
  async execute(): Promise<void> {
    await Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "deep-5-action",
  description: "Level 5",
  effect: "read-only",
})
class Deep5Action {
  async execute(): Promise<void> {
    await Promise.resolve();
  }
}

/** Side paths nested inside each other, one level per `.onError(…)`. */
function nested(actions: readonly (typeof Deep1Action)[]): PathBuilder {
  const [first, ...rest] = actions;
  if (first === undefined) throw new RangeError("at least one level");
  const side = toAction(first);
  const inner = rest.length === 0 ? side : side.onError(DeliveryError, nested(rest));
  return inner.toFinish(DraftKitWorkflowFinish);
}

const workflowNesting = (
  levels: readonly (typeof Deep1Action)[],
  maxPathDepth?: number,
): abstract new () => unknown => {
  @Workflow({
    defaults: { models: { maxTokens: 1000 } },
    name: "nesting-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,

    // every action counts as a step (#1278): the default would warn of its worst case
    executionLimits: { maxSteps: 30, ...(maxPathDepth === undefined ? {} : { maxPathDepth }) },
    flow: [
      onStart(SecondKitWorkflowStart)
        .toAgent(EditKitAgent)
        .onError(DeliveryError, nested(levels))
        .toFinish(DraftKitWorkflowFinish),
    ],
  })
  class NestingWorkflow {}
  return NestingWorkflow;
};

const fourLevels = [Deep1Action, Deep2Action, Deep3Action, Deep4Action];
const fiveLevels = [...fourLevels, Deep5Action];

const tooDeep = {
  code: "flow.path-too-deep",
  message:
    "nesting-workflow: the path onStart(SecondKitWorkflowStart) nests 5 levels at deep-5-action (limit 4) — move the branch into a child workflow (agboss generate workflow …)",
  nodes: ["deep-5-action"],
};

describe("AC10: path too deep — a warning of the language", () => {
  it("a path exactly 4 levels deep passes", () => {
    expect(checkWorkflow(workflowNesting(fourLevels))).toMatchObject({ errors: [], warnings: [] });
  });

  it("5 levels warn, naming the workflow, the path, the node, the limit and the fix", () => {
    expect(checkWorkflow(workflowNesting(fiveLevels))).toMatchObject({
      errors: [],
      warnings: [tooDeep],
    });
  });

  it("the analyser takes no strict option: one verdict, a warning is never an error (#1464)", () => {
    // @ts-expect-error `strict` is gone from AnalyseOptions: only the gate promotes a warning
    const result = checkWorkflow(workflowNesting(fiveLevels), { strict: true });

    expect(result).toMatchObject({ errors: [], warnings: [tooDeep] });
  });

  it("the limit is set in executionLimits.maxPathDepth", () => {
    const workflow = workflowNesting(fiveLevels, 5);

    expect(checkWorkflow(workflow)).toMatchObject({ errors: [], warnings: [] });
  });
});
