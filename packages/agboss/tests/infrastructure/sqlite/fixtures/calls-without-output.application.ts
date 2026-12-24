/** #1923: two agents, one after the other; their tools give no output: one throws, one is declined. */
import {
  Agent,
  inline,
  PauseRespondent,
  Tool,
  ToolApproval,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../../src/dto/index.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";
import { days, hours } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { onStart } from "../../../helpers/flow.js";
import { sqliteTestStorage } from "./sqlite-test-storage.js";

/** What the first agent leaves for the second. */
export class NoteDto {
  @Text()
  note!: string;
}

const texts = { input: WorkflowStartTextDto, output: WorkflowFinishTextDto };

@Tool({ name: "broken-tool", description: "Throws", effect: "read-only", ...texts })
export class BrokenTool {
  execute(): Promise<WorkflowFinishTextDto> {
    return Promise.reject(new Error("the desk is closed"));
  }
}

@ToolApproval({
  name: "asked-tool-approval",
  description: "A person approves",
  respondent: PauseRespondent.Owner,
  timeout: days(1),
})
class AskedToolApproval {}

@Tool({
  name: "asked-tool",
  description: "Waits for a person",
  effect: "read-only",
  approval: AskedToolApproval,
  ...texts,
})
export class AskedTool {
  execute({ text }: WorkflowStartTextDto): Promise<WorkflowFinishTextDto> {
    return Promise.resolve({ text });
  }
}

@Agent({
  name: "first-agent",
  description: "Calls first",
  prompt: inline("Call the tools."),
  model: "test/first",
  output: NoteDto,
  tools: [BrokenTool],
})
export class FirstAgent {}

@Agent({
  name: "second-agent",
  description: "Calls second",
  prompt: inline("Call the tool."),
  model: "test/second",
  input: { note: NoteDto },
  tools: [AskedTool],
})
export class SecondAgent {}

@WorkflowStart({
  name: "calls-workflow-start",
  description: "A question",
  input: WorkflowStartTextDto,
})
export class CallsStart {}

@WorkflowFinish({
  name: "calls-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
class CallsFinish {}

@Workflow({
  name: "calls-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(CallsStart).toAgent(FirstAgent).toAgent(SecondAgent).toFinish(CallsFinish)],
  defaults: { models: { maxTokens: 1000, temperature: 0 }, tools: { maxToolCalls: 3 } },
})
class CallsWorkflow {}

@Application({
  name: "calls-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [CallsWorkflow],
  storage: sqliteTestStorage(),
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class CallsApplication {}
