/**
 * #1876: a tree that rests at an approval for a week, in an application that keeps a finished run for an hour and its tree's
 * rows for a day: the shortest way to a pause that is still open when the retention of its ended tree is over.
 */
import { Application } from "../../../src/application/application.js";
import { Text, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Agent,
  PauseRespondent,
  Tool,
  ToolApproval,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
} from "../../../src/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/** The charges made: none in a tree nobody answered in time. */
export const charged: string[] = [];

export class ChargeDto {
  @Text({ prompt: "what to charge" })
  text!: string;
}

@ToolApproval({
  name: "week-tool-approval",
  description: "The thread's owner approves the charge",
  respondent: PauseRespondent.Owner,
  timeout: days(7),
})
class WeekToolApproval {}

@Tool({
  name: "week-charge-tool",
  description: "Charges the card",
  effect: "read-only",
  approval: WeekToolApproval,
  input: ChargeDto,
  output: ChargeDto,
})
export class WeekCharge {
  execute(input: ChargeDto): Promise<ChargeDto> {
    charged.push(input.text);
    return Promise.resolve(input);
  }
}

@Agent({
  name: "week-clerk-agent",
  description: "Charges",
  prompt: inline("Do what you are asked."),
  tools: [WeekCharge],
  model: "test/clerk",
  input: { message: WorkflowStartTextDto },
  output: ChargeDto,
})
export class WeekClerk {}

@WorkflowStart({
  name: "week-workflow-start",
  description: "A request",
  input: WorkflowStartTextDto,
})
export class WeekWorkflowStart {}

@WorkflowFinish({ name: "week-workflow-finish", description: "The receipt", output: ChargeDto })
class WeekWorkflowFinish {}

@Workflow({
  name: "week-workflow",
  version: "1.0.0",
  runTtl: hours(1),
  historyTtl: hours(1),
  defaults: { models: { maxTokens: 100, temperature: 0 }, tools: { maxToolCalls: 8 } },
  flow: [onStart(WeekWorkflowStart)
    .toAgent(WeekClerk)
    .toFinish(WeekWorkflowFinish)],
})
class WeekWorkflow {}

@Application({
  name: "week-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [WeekWorkflow],
  budgets: TEST_BUDGETS,
})
export class WeekApplication {}

@Application({
  name: "week-sqlite-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage(),
  workflows: [WeekWorkflow],
  budgets: TEST_BUDGETS,
})
export class WeekSqliteApplication {}
