import {
  Agent,
  ChildPlacement,
  PauseRespondent,
  Tool,
  ToolApproval,
  Ttl,
  Workflow,
  WorkflowStart,
  inline,
} from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";
import { days } from "../../../../src/units/index.js";
import { onStart } from "../../../helpers/flow.js";
import { sqliteTestStorage } from "../../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { TEST_BUDGETS } from "../../fixtures/budgets.js";
import { ItemReviewWorkflowStart, ItemReviewedWorkflowFinish } from "./children.workflow.js";
import { ItemDto, ItemResultDto } from "./fan-out.workflow.js";

/**
 * #1689: a child on any instance whose tool call waits for a person for up to two months — longer than every retention of the
 * application, so the sweep of ended trees' leases looks at the paused child's released lease again and again.
 */

@ToolApproval({
  name: "patient-tool-approval",
  description: "The thread's owner approves the tool call, weeks later",
  respondent: PauseRespondent.Owner,
  timeout: days(60),
})
export class PatientToolApproval {}

@Tool({
  name: "patient-review-tool",
  description: "Confirms an item's review",
  effect: "read-only",
  approval: PatientToolApproval,
  input: ItemResultDto,
  output: ItemResultDto,
})
export class PatientReviewTool {
  execute(input: ItemResultDto): Promise<ItemResultDto> {
    return Promise.resolve(input);
  }
}

@Agent({
  name: "patient-reviewer-agent",
  description: "Reviews one item once its owner approves",
  prompt: inline("Review the item."),
  model: "moonshotai/kimi-k2.6",
  tools: [PatientReviewTool],
  input: { item: ItemDto },
  output: ItemResultDto,
})
export class PatientReviewerAgent {}

@Workflow({
  placement: ChildPlacement.AnyWorker,
  defaults: { models: { maxTokens: 1000 } },
  name: "patient-review-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ItemReviewWorkflowStart)
      .toAgent(PatientReviewerAgent)
      .toFinish(ItemReviewedWorkflowFinish),
  ],
})
export class PatientReviewWorkflow {}

@WorkflowStart({
  name: "patient-parent-workflow-start",
  description: "One item reviewed on any instance",
  input: ItemDto,
})
export class PatientParentWorkflowStart {}

@Workflow({
  name: "patient-parent-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(PatientParentWorkflowStart)
      .toWorkflow(PatientReviewWorkflow)
      .toFinish(ItemReviewedWorkflowFinish),
  ],
})
export class PatientParentWorkflow {}

@Application({
  name: "patient-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [PatientParentWorkflow, PatientReviewWorkflow],
  budgets: TEST_BUDGETS,
})
export class PatientApplication {}

@Application({
  name: "patient-sqlite-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage(),
  workflows: [PatientParentWorkflow, PatientReviewWorkflow],
  budgets: TEST_BUDGETS,
})
export class PatientSqliteApplication {}
