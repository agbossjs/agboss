import { Text, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Agent,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  Ttl,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { secret } from "../../../src/environments/secret.js";
import { ModelProvider, ModelCost } from "../../../src/models/index.js";
import { GeminiDriver } from "../../../src/models/model-drivers.js";
import { PromptCaching } from "../../../src/models/prompt-caching.js";
import { Reasoning } from "../../../src/models/reasoning.js";
import { minutes, seconds, days } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { ChatStart, Reply } from "../../channels/approval.workflow.js";
import { PRICES } from "./gemini.fixture.js";

/** An agent on `GeminiDriver` with a tool of its own and an answer tool: the loop of #1518 AC1. */

export class ReviewDto {
  @Text({ prompt: "the contract clause the review rests on" })
  clause!: string;
}

export class ClauseQueryDto {
  @Text({ prompt: "the clause's number" })
  number!: string;
}

@Tool({
  name: "clause-text-tool",
  description: "The text of a contract clause",
  effect: "read-only",
  input: ClauseQueryDto,
  output: ReviewDto,
})
export class ClauseTextTool {
  execute({ number }: ClauseQueryDto): Promise<ReviewDto> {
    return Promise.resolve({ clause: `clause ${number}` });
  }
}

@Agent({
  name: "gemini-reader-agent",
  description: "Reviews the contract, reading its clauses",
  prompt: inline("Read the clauses you need, then cite the one your review rests on."),
  model: "gemini-2.5-flash",
  input: { message: WorkflowStartTextDto },
  output: ReviewDto,
  tools: [ClauseTextTool],
})
export class GeminiReaderAgent {}

@WorkflowStart({
  name: "gemini-start-workflow-start",
  description: "A contract",
  input: WorkflowStartTextDto,
})
export class GeminiStart {}

@WorkflowFinish({
  name: "gemini-finish-workflow-finish",
  description: "The review",
  output: ReviewDto,
})
export class GeminiFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "gemini-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(GeminiStart)
      .toAgent(GeminiReaderAgent)
      .toFinish(GeminiFinish),
  ],
})
export class GeminiWorkflow {}

/** An agent that answers in text, a tool read on the way: its calls are the streamed ones (an answer by a tool is not). */
@Agent({
  name: "gemini-talk-agent",
  description: "Answers in text, reading the clauses it needs",
  prompt: inline("Read the clause you need, then say what it says."),
  model: "gemini-2.5-flash",
  tools: [ClauseTextTool],
})
export class GeminiTalkAgent {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "gemini-talk-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ChatStart)
      .toAgent(GeminiTalkAgent)
      .toFinish(Reply),
  ],
})
export class GeminiTalkWorkflow {}

@ModelProvider({
  name: "gemini-app-provider",
  description: "Gemini on AI Studio, stubbed",
  driver: GeminiDriver({ apiKey: secret("GEMINI_API_KEY") }),
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromPrices(PRICES),
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
})
export class GeminiAppProvider {}

@Application({
  name: "gemini-application",
  modelProvider: GeminiAppProvider,
  version: "1.0.0",
  workflows: [GeminiWorkflow, GeminiTalkWorkflow],
  providers: [GeminiAppProvider],
  budgets: TEST_BUDGETS,
})
export class GeminiApplication {}
