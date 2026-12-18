import {
  Agent,
  listOf,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
  Action,
  inline,
  Ttl,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toWorkflow } from "../../helpers/flow.js";
import {
  BatchSummaryDto,
  ConfirmOrderTool,
  CustomerOrderConfirmationChannel,
  FinanceDeskRefundApprovalChannel,
  AutoRefundChannel,
  PauseLog,
  RefundDoneDto,
  RefundRequestDto,
  RefundTool,
  SeenPausedExecutionRepository,
} from "./pauses.workflow.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { seconds, days } from "../../../src/units/index.js";

/**
 * #267 × #263 — pauses inside child workflows: a child whose agent waits on a channel role, alone
 * (the customer confirms: `PauseRespondent.Owner`, its id in `result.pending`) or one child per
 * order, several waiting at once (the finance desk: `PauseRespondent.Delegate`, its id sent to the
 * desk). Every pause shows in the root's `result.pending` and is resumed by its id.
 */

@WorkflowStart({
  name: "refund-one-workflow-start",
  description: "One order",
  input: RefundRequestDto,
})
export class RefundOneWorkflowStart {}

@WorkflowFinish({
  name: "refund-one-workflow-finish",
  description: "The order refunded",
  output: RefundDoneDto,
})
export class RefundOneWorkflowFinish {}

/** Refunds (the desk approves) or confirms (the customer does) one order. */
@Agent({
  name: "child-refund-agent",
  description: "Handles one order",
  prompt: inline("Handle the order."),
  model: "moonshotai/kimi-k2.6",
  tools: [RefundTool, ConfirmOrderTool],
  input: { request: RefundRequestDto },
  output: RefundDoneDto,
})
export class ChildRefundAgent {}

/** The child: one order, one agent that may wait for an answer. */
@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "refund-one-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(RefundOneWorkflowStart)
      .toAgent(ChildRefundAgent)
      .toFinish(RefundOneWorkflowFinish),
  ],
})
export class RefundOneWorkflow {}

@WorkflowStart({
  name: "single-child-workflow-start",
  description: "One order",
  input: RefundRequestDto,
})
export class SingleChildWorkflowStart {}

@WorkflowFinish({
  name: "single-child-workflow-finish",
  description: "The order handled",
  output: RefundDoneDto,
})
export class SingleChildWorkflowFinish {}

/** One child: the parent goes on to its finish once the child's pause is answered. */
@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "single-child-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(SingleChildWorkflowStart)
      .toWorkflow(RefundOneWorkflow)
      .toFinish(SingleChildWorkflowFinish),
  ],
})
export class SingleChildWorkflow {}

@WorkflowStart({
  name: "child-batch-workflow-start",
  description: "The orders to refund",
  input: listOf(RefundRequestDto),
})
export class ChildBatchWorkflowStart {}

@Action({
  timeout: seconds(30),
  name: "child-batch-action",
  description: "What was refunded",
  effect: "read-only",
  input: { refunds: listOf(RefundDoneDto) },
  output: BatchSummaryDto,
})
export class ChildBatchAction {
  async execute(input: {
    readonly refunds: readonly Tracked<RefundDoneDto>[];
  }): Promise<BatchSummaryDto> {
    return {
      text: input.refunds.map((refund) => refund.orderId)
        .join(", "),
    };
  }
}

@WorkflowFinish({
  name: "child-batch-workflow-finish",
  description: "What was refunded",
  output: BatchSummaryDto,
})
export class ChildBatchWorkflowFinish {}

/** One child per order: several children wait at once, each resumed by its own pause's id. */
@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "child-batch-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ChildBatchWorkflowStart)
      .forEachItem(toWorkflow(RefundOneWorkflow), { takeFirst: 5, maxConcurrency: 3 })
      .join()
      .toAction(ChildBatchAction)
      .toFinish(ChildBatchWorkflowFinish),
  ],
})
export class ChildBatchWorkflow {}

@Application({
  name: "child-pauses-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [SingleChildWorkflow, ChildBatchWorkflow],
  providers: [
    FinanceDeskRefundApprovalChannel,
    AutoRefundChannel,
    CustomerOrderConfirmationChannel,
    SeenPausedExecutionRepository,
  ],
  observers: [PauseLog],
  budgets: TEST_BUDGETS,
})
export class ChildPausesApplication {}
