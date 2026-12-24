import {
  Action,
  ChildPlacement,
  listOf,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { days, hours, minutes } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import {
  ItemDto,
  ItemResultDto,
  SummaryAction,
  SummaryWorkflowFinish,
} from "../../flow/runtime/fixtures/fan-out.workflow.js";
import { onStart, toWorkflow } from "../../helpers/flow.js";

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

/** What the last child's step waits for; none: it ends at once. */
export const waitingSlots = { gate: undefined as Promise<void> | undefined };

@Action({
  timeout: hours(1),
  name: "waiting-slots-action",
  description: "The item as its result",
  effect: "read-only",
  input: { item: ItemDto },
  output: ItemResultDto,
})
export class WaitingSlotsAction {
  async execute(input: { readonly item: Tracked<ItemDto> }): Promise<ItemResultDto> {
    await waitingSlots.gate;
    return { name: input.item.name };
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

@WorkflowStart({
  name: "waiting-slots-batch-workflow-start",
  description: "Items, each run by a chain of two children",
  input: listOf(ItemDto),
})
export class WaitingSlotsBatchStart {}

@Workflow({
  ...options,
  name: "waiting-slots-batch-workflow",
  placement: AnyWorker,
  flow: [
    onStart(WaitingSlotsBatchStart)
      .forEachItem(toWorkflow(WaitingSlotsSecondWorkflow), { takeFirst: 5, maxConcurrency: 3 })
      .join()
      .toAction(SummaryAction)
      .toFinish(SummaryWorkflowFinish),
  ],
})
export class WaitingSlotsBatchWorkflow {}

@WorkflowStart({
  name: "waiting-slots-batches-workflow-start",
  description: "Items for one child",
  input: listOf(ItemDto),
})
export class WaitingSlotsBatchesStart {}

@Workflow({
  ...options,
  name: "waiting-slots-batches-workflow",
  flow: [
    onStart(WaitingSlotsBatchesStart)
      .toWorkflow(WaitingSlotsBatchWorkflow)
      .toFinish(SummaryWorkflowFinish),
  ],
})
export class WaitingSlotsBatchesWorkflow {}

@WorkflowStart({
  name: "waiting-slots-elsewhere-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class WaitingSlotsElsewhereStart {}

@WorkflowStart({
  name: "waiting-slots-parent-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class WaitingSlotsParentStart {}

@WorkflowStart({
  name: "waiting-slots-parents-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class WaitingSlotsParentsStart {}

@Workflow({
  ...options,
  name: "waiting-slots-elsewhere-workflow",
  placement: ChildPlacement.OtherWorker,
  flow: [
    onStart(WaitingSlotsElsewhereStart)
      .toAction(WaitingSlotsAction)
      .toFinish(WaitingSlotsWorkflowFinish),
  ],
})
export class WaitingSlotsElsewhereWorkflow {}

@Workflow({
  ...options,
  name: "waiting-slots-parent-workflow",
  placement: AnyWorker,
  flow: [
    onStart(WaitingSlotsParentStart)
      .toWorkflow(WaitingSlotsElsewhereWorkflow)
      .toFinish(WaitingSlotsWorkflowFinish),
  ],
})
export class WaitingSlotsParentWorkflow {}

@Workflow({
  ...options,
  name: "waiting-slots-parents-workflow",
  flow: [
    onStart(WaitingSlotsParentsStart)
      .toWorkflow(WaitingSlotsParentWorkflow)
      .toFinish(WaitingSlotsWorkflowFinish),
  ],
})
export class WaitingSlotsParentsWorkflow {}

@Application({
  name: "waiting-slots-application",
  version: "1.0.0",
  workflows: [WaitingSlotsRootWorkflow, WaitingSlotsParentsWorkflow, WaitingSlotsBatchesWorkflow],
  budgets: TEST_BUDGETS,
  executionLimits: { maxConcurrentSteps: 2, childClaimTimeout: minutes(3) },
})
export class WaitingSlotsApplication {}
