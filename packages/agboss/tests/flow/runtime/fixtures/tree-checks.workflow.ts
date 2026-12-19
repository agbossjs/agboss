import { OwnerToolApproval } from "../../fixtures/owner-approval.fixture.js";
import { Text } from "../../../../src/dto/index.js";
import {
  Agent,
  listOf,
  Tool,
  Workflow,
  WorkflowStart,
  inline,
  Ttl,
} from "../../../../src/index.js";
import { onStart, toWorkflow } from "../../../helpers/flow.js";
import { BatchDoneWorkflowFinish, BatchDoneAction } from "./tree-batch.workflow.js";
import { TaskDoneDto, TaskDoneWorkflowFinish, TaskDto } from "./tree-task.workflow.js";
import { days } from "../../../../src/units/index.js";

/** #264 PR 2 — a paused child holds no slot: checks of tasks, one asking for a confirmation. */

export class TaskConfirmationDto {
  @Text({ prompt: "the task to confirm" })
  name!: string;
}

@Tool({
  name: "confirm-task-tool",
  description: "Confirms a task",
  effect: "read-only",
  approval: OwnerToolApproval,
  input: TaskConfirmationDto,
  output: TaskConfirmationDto,
})
export class ConfirmTaskTool {
  execute(input: TaskConfirmationDto): Promise<TaskConfirmationDto> {
    return Promise.resolve(input);
  }
}

@Agent({
  name: "task-checker-agent",
  description: "Checks one task, asking for a confirmation when it must",
  prompt: inline("Check the task."),
  model: "moonshotai/kimi-k2.6",
  tools: [ConfirmTaskTool],
  input: { task: TaskDto },
  output: TaskDoneDto,
})
export class TaskCheckerAgent {}

@WorkflowStart({ name: "task-check-workflow-start", description: "One task", input: TaskDto })
export class TaskCheckWorkflowStart {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "task-check-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(TaskCheckWorkflowStart)
      .toAgent(TaskCheckerAgent)
      .toFinish(TaskDoneWorkflowFinish),
  ],
})
export class TaskCheckWorkflow {}

@WorkflowStart({
  name: "checks-workflow-start",
  description: "The tasks to check",
  input: listOf(TaskDto),
})
export class ChecksWorkflowStart {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "checks-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ChecksWorkflowStart)
      .forEachItem(toWorkflow(TaskCheckWorkflow), { takeFirst: 10, maxConcurrency: 5 })
      .join()
      .toAction(BatchDoneAction)
      .toFinish(BatchDoneWorkflowFinish),
  ],
  executionLimits: { maxConcurrency: 1 },
})
export class ChecksWorkflow {}
