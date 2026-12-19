import {
  listOf,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  Ttl,
} from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import { TEST_BUDGETS } from "../../fixtures/budgets.js";
import {
  MortalExecutionLeaseRepository,
  RecoveryLog,
  StampedExecutionRecordRepository,
} from "../../../infrastructure/fixtures/recovery.workflow.js";
import { onStart, toWorkflow } from "../../../helpers/flow.js";
import {
  ItemDto,
  ItemResultDto,
  SummaryWorkflowFinish,
  SummaryAction,
} from "./fan-out.workflow.js";
import { RecoverableItemAction } from "./launch-recovery.workflow.js";
import { ChildEventLog } from "./children.workflow.js";
import { days } from "../../../../src/units/index.js";

/**
 * #263 S24 (#265): a child interrupted by its instance's stop — the item "hold" waits inside its
 * child until the execution is stopped, its siblings' children finish — and continued by another
 * instance: only the interrupted child goes on, with the id it started with.
 */

@WorkflowStart({
  name: "hold-check-workflow-start",
  description: "One item, maybe held",
  input: ItemDto,
})
export class HoldCheckWorkflowStart {}

@WorkflowFinish({
  name: "hold-checked-workflow-finish",
  description: "The item, done",
  output: ItemResultDto,
})
export class HoldCheckedWorkflowFinish {}

@Workflow({
  name: "hold-check-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(HoldCheckWorkflowStart)
      .toAction(RecoverableItemAction)
      .toFinish(HoldCheckedWorkflowFinish),
  ],
})
export class HoldCheckWorkflow {}

@WorkflowStart({
  name: "hold-items-workflow-start",
  description: "The items, each in its own child",
  input: listOf(ItemDto),
})
export class HoldItemsWorkflowStart {}

@Workflow({
  name: "hold-items-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(HoldItemsWorkflowStart)
      .forEachItem(toWorkflow(HoldCheckWorkflow), { takeFirst: 10 })
      .join()
      .toAction(SummaryAction)
      .toFinish(SummaryWorkflowFinish),
  ],
})
export class HoldItemsWorkflow {}

@Application({
  name: "child-recovery-application",
  version: "1.0.0",
  workflows: [HoldItemsWorkflow],
  observers: [RecoveryLog, ChildEventLog],
  providers: [MortalExecutionLeaseRepository, StampedExecutionRecordRepository],
  budgets: TEST_BUDGETS,
})
export class ChildRecoveryApplication {}
