import {
  Agent,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  Ttl,
} from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../../src/dto/index.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";
import { days } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { onStart } from "../../../helpers/flow.js";

@WorkflowStart({
  name: "fair-workflow-start",
  description: "A message",
  input: WorkflowStartTextDto,
})
class FairStart {}

@WorkflowFinish({
  name: "fair-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
class FairFinish {}

@Agent({
  name: "fair-agent",
  description: "Answers",
  prompt: inline("Answer."),
  model: "test/chat",
})
class FairAgent {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "fair-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(FairStart).toAgent(FairAgent).toFinish(FairFinish)],
})
class FairWorkflow {}

/** An application that declares one field of `queueFairness`: the profiles change the others. */
@Application({
  name: "fair-application",
  version: "1.0.0",
  workflows: [FairWorkflow],
  budgets: TEST_BUDGETS,
  modelProvider: TestModelProvider,
  executionLimits: { maxConcurrentSteps: 4 },
  queueFairness: { maxConcurrentPerTenantOnInstance: 2 },
})
export class FairApplication {}
