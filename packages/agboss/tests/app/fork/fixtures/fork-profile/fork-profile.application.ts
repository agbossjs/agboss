import {
  Agent,
  Application,
  inline,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../../../src/index.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../../../src/dto/index.js";
import { TestModelProvider } from "../../../../../src/testing/test-model-provider.js";
import { days } from "../../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../../flow/fixtures/budgets.js";
import { onStart } from "../../../../helpers/flow.js";

@Agent({
  name: "profile-agent",
  description: "Answers a question",
  prompt: inline("Answer politely."),
  model: "test/chat",
})
export class ProfileAgent {}

@WorkflowStart({
  name: "fork-profile-workflow-start",
  description: "A question",
  input: WorkflowStartTextDto,
})
export class ForkProfileStart {}

@WorkflowFinish({
  name: "fork-profile-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class ForkProfileFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "fork-profile-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(ForkProfileStart).toAgent(ProfileAgent).toFinish(ForkProfileFinish)],
})
export class ForkProfileWorkflow {}

@Application({
  name: "fork-profile-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [ForkProfileWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(7) },
})
export class ForkProfileApplication {}
