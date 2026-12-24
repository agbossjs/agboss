import {
  Action,
  ChildPlacement,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { days, hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { ItemDto, ItemResultDto } from "../../flow/runtime/fixtures/fan-out.workflow.js";
import { onStart } from "../../helpers/flow.js";

/**
 * A chain of three `AnyWorker` children, each of which only waits for the next one, on an instance with two step slots: a child that
 * waits works no step, so it may keep no place from the child it waits for.
 */
const options = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
} as const;
const { AnyWorker } = ChildPlacement;

@Action({
  timeout: hours(1),
  name: "waiting-slots-action",
  description: "The item as its result",
  effect: "read-only",
  input: { item: ItemDto },
  output: ItemResultDto,
})
export class WaitingSlotsAction {
  execute(input: { readonly item: Tracked<ItemDto> }): Promise<ItemResultDto> {
    return Promise.resolve({ name: input.item.name });
  }
}

@WorkflowFinish({
  name: "waiting-slots-workflow-finish",
  description: "The item",
  output: ItemResultDto,
})
export class WaitingSlotsWorkflowFinish {}

@WorkflowStart({
  name: "waiting-slots-third-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class WaitingSlotsThirdStart {}

@Workflow({
  ...options,
  name: "waiting-slots-third-workflow",
  placement: AnyWorker,
  flow: [
    onStart(WaitingSlotsThirdStart)
      .toAction(WaitingSlotsAction)
      .toFinish(WaitingSlotsWorkflowFinish),
  ],
})
export class WaitingSlotsThirdWorkflow {}

@WorkflowStart({
  name: "waiting-slots-second-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class WaitingSlotsSecondStart {}

@Workflow({
  ...options,
  name: "waiting-slots-second-workflow",
  placement: AnyWorker,
  flow: [
    onStart(WaitingSlotsSecondStart)
      .toWorkflow(WaitingSlotsThirdWorkflow)
      .toFinish(WaitingSlotsWorkflowFinish),
  ],
})
export class WaitingSlotsSecondWorkflow {}

@WorkflowStart({
  name: "waiting-slots-first-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class WaitingSlotsFirstStart {}

@Workflow({
  ...options,
  name: "waiting-slots-first-workflow",
  placement: AnyWorker,
  flow: [
    onStart(WaitingSlotsFirstStart)
      .toWorkflow(WaitingSlotsSecondWorkflow)
      .toFinish(WaitingSlotsWorkflowFinish),
  ],
})
export class WaitingSlotsFirstWorkflow {}

@WorkflowStart({
  name: "waiting-slots-root-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class WaitingSlotsRootStart {}

@Workflow({
  ...options,
  name: "waiting-slots-root-workflow",
  flow: [
    onStart(WaitingSlotsRootStart)
      .toWorkflow(WaitingSlotsFirstWorkflow)
      .toFinish(WaitingSlotsWorkflowFinish),
  ],
})
export class WaitingSlotsRootWorkflow {}

@Application({
  name: "waiting-slots-application",
  version: "1.0.0",
  workflows: [WaitingSlotsRootWorkflow],
  budgets: TEST_BUDGETS,
  executionLimits: { maxConcurrentSteps: 2 },
})
export class WaitingSlotsApplication {}
