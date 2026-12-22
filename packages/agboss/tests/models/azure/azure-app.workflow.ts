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
import { env, secret } from "../../../src/environments/index.js";
import { ModelProvider, ModelCost } from "../../../src/models/index.js";
import { AzureOpenAIDriver } from "../../../src/models/azure/azure-drivers.js";
import { AzureAuth } from "../../../src/cloud/auth-descriptors.js";
import { PromptCaching } from "../../../src/models/prompt-caching.js";
import { Reasoning } from "../../../src/models/reasoning.js";
import { days, minutes, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { ChatStart, Reply } from "../../channels/approval.workflow.js";
import { MODEL, PRICE } from "./azure.fixture.js";

/** An agent on `` with a tool of its own and an answer tool: the loop of #1518 AC1. */

export class AzureReviewDto {
  @Text({ prompt: "the contract clause the review rests on" })
  clause!: string;
}

export class AzureClauseQueryDto {
  @Text({ prompt: "the clause's number" })
  number!: string;
}

@Tool({
  name: "azure-clause-text-tool",
  description: "The text of a contract clause",
  effect: "read-only",
  input: AzureClauseQueryDto,
  output: AzureReviewDto,
})
export class AzureClauseTextTool {
  execute({ number }: AzureClauseQueryDto): Promise<AzureReviewDto> {
    return Promise.resolve({ clause: `clause ${number}` });
  }
}

@Agent({
  name: "azure-reader-agent",
  description: "Reviews the contract, reading its clauses",
  prompt: inline("Read the clauses you need, then cite the one your review rests on."),
  model: "gpt-4.1",
  input: { message: WorkflowStartTextDto },
  output: AzureReviewDto,
  tools: [AzureClauseTextTool],
})
export class AzureReaderAgent {}

@WorkflowStart({
  name: "azure-start-workflow-start",
  description: "A contract",
  input: WorkflowStartTextDto,
})
export class AzureStart {}

@WorkflowFinish({
  name: "azure-finish-workflow-finish",
  description: "The review",
  output: AzureReviewDto,
})
export class AzureFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "azure-workflow",
  version: "1.0.0",
  historyTtl: Ttl.Forever,
  runTtl: days(7),
  flow: [
    onStart(AzureStart)
      .toAgent(AzureReaderAgent)
      .toFinish(AzureFinish),
  ],
})
export class AzureWorkflow {}

/** An agent that answers in text, a tool read on the way: its calls are the streamed ones (an answer by a tool is not). */
@Agent({
  name: "azure-talk-agent",
  description: "Answers in text, reading the clauses it needs",
  prompt: inline("Read the clause you need, then say what it says."),
  model: "gpt-4.1",
  tools: [AzureClauseTextTool],
})
export class AzureTalkAgent {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "azure-talk-workflow",
  version: "1.0.0",
  historyTtl: Ttl.Forever,
  runTtl: days(7),
  flow: [
    onStart(ChatStart)
      .toAgent(AzureTalkAgent)
      .toFinish(Reply),
  ],
})
export class AzureTalkWorkflow {}

@ModelProvider({
  name: "azure-app-provider",
  description: "Azure driver, stubbed",
  driver: AzureOpenAIDriver({ endpoint: env("AZURE_OPENAI_ENDPOINT"), auth: AzureAuth.entraId(), deployments: { "gpt-4.1": env("AZURE_DEPLOYMENT") } }),
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromPrices({ [MODEL]: PRICE }),
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
})
export class AzureAppProvider {}

@Application({
  name: "azure-application",
  modelProvider: AzureAppProvider,
  version: "1.0.0",
  workflows: [AzureWorkflow, AzureTalkWorkflow],
  providers: [AzureAppProvider],
  budgets: TEST_BUDGETS,
})
export class AzureApplication {}
