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
import { BedrockDriver } from "../../../src/models/bedrock/bedrock-drivers.js";
import { AwsAuth } from "../../../src/cloud/auth-descriptors.js";
import { PromptCaching } from "../../../src/models/prompt-caching.js";
import { Reasoning } from "../../../src/models/reasoning.js";
import { days, minutes, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { ChatStart, Reply } from "../../channels/approval.workflow.js";
import { MODEL, PRICE } from "./bedrock.fixture.js";

/** An agent on `` with a tool of its own and an answer tool: the loop of #1518 AC1. */

export class BedrockReviewDto {
  @Text({ prompt: "the contract clause the review rests on" })
  clause!: string;
}

export class BedrockClauseQueryDto {
  @Text({ prompt: "the clause's number" })
  number!: string;
}

@Tool({
  name: "bedrock-clause-text-tool",
  description: "The text of a contract clause",
  effect: "read-only",
  input: BedrockClauseQueryDto,
  output: BedrockReviewDto,
})
export class BedrockClauseTextTool {
  execute({ number }: BedrockClauseQueryDto): Promise<BedrockReviewDto> {
    return Promise.resolve({ clause: `clause ${number}` });
  }
}

@Agent({
  name: "bedrock-reader-agent",
  description: "Reviews the contract, reading its clauses",
  prompt: inline("Read the clauses you need, then cite the one your review rests on."),
  model: MODEL,
  input: { message: WorkflowStartTextDto },
  output: BedrockReviewDto,
  tools: [BedrockClauseTextTool],
})
export class BedrockReaderAgent {}

@WorkflowStart({
  name: "bedrock-start-workflow-start",
  description: "A contract",
  input: WorkflowStartTextDto,
})
export class BedrockStart {}

@WorkflowFinish({
  name: "bedrock-finish-workflow-finish",
  description: "The review",
  output: BedrockReviewDto,
})
export class BedrockFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "bedrock-workflow",
  version: "1.0.0",
  historyTtl: Ttl.Forever,
  runTtl: days(7),
  flow: [onStart(BedrockStart)
    .toAgent(BedrockReaderAgent)
    .toFinish(BedrockFinish)],
})
export class BedrockWorkflow {}

/** An agent that answers in text, a tool read on the way: its calls are the streamed ones (an answer by a tool is not). */
@Agent({
  name: "bedrock-talk-agent",
  description: "Answers in text, reading the clauses it needs",
  prompt: inline("Read the clause you need, then say what it says."),
  model: MODEL,
  tools: [BedrockClauseTextTool],
})
export class BedrockTalkAgent {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "bedrock-talk-workflow",
  version: "1.0.0",
  historyTtl: Ttl.Forever,
  runTtl: days(7),
  flow: [onStart(ChatStart)
    .toAgent(BedrockTalkAgent)
    .toFinish(Reply)],
})
export class BedrockTalkWorkflow {}

@ModelProvider({
  name: "bedrock-app-provider",
  description: "Bedrock driver, stubbed",
  driver: BedrockDriver({ region: env("AWS_REGION"), auth: AwsAuth.iam() }),
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromPrices({ [MODEL]: PRICE }),
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
})
export class BedrockAppProvider {}

@Application({
  name: "bedrock-application",
  modelProvider: BedrockAppProvider,
  version: "1.0.0",
  workflows: [BedrockWorkflow, BedrockTalkWorkflow],
  providers: [BedrockAppProvider],
  budgets: TEST_BUDGETS,
})
export class BedrockApplication {}

@ModelProvider({
  name: "bedrock-keys-provider",
  description: "Bedrock on access keys held in secrets",
  driver: BedrockDriver({
    region: "us-east-1",
    auth: AwsAuth.credentials({
      accessKeyId: secret("AWS_ACCESS_KEY_ID"),
      secretAccessKey: secret("AWS_SECRET_ACCESS_KEY"),
      sessionToken: secret.optional("AWS_SESSION_TOKEN"),
    }),
  }),
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromPrices({ [MODEL]: PRICE }),
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
})
export class BedrockKeysProvider {}

@Application({
  name: "bedrock-keys-application",
  modelProvider: BedrockKeysProvider,
  version: "1.0.0",
  workflows: [BedrockWorkflow, BedrockTalkWorkflow],
  providers: [BedrockKeysProvider],
  budgets: TEST_BUDGETS,
})
export class BedrockKeysApplication {}
