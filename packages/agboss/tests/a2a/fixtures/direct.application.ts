import { hours, minutes, Ttl, seconds, days } from "../../../src/units/index.js";
// #860 — an application with a direct-reply skill: a quote agent (one read-only tool) that answers
// with a direct A2A `Message`, beside an ordinary task skill (an action). The quote skill is the
// expose's `defaultSkill`. Stores: the in-memory defaults (DirectApplication), the SQLite files of
// the instances' environment (SqliteDirectApplication, two instances).
import { A2AEndpoint, A2AReply } from "../../../src/a2a/a2a-endpoint.decorator.js";
import { WorkflowFinishFileDto } from "../../../src/dto/standard/file.js";
import { FilePolicy } from "../../../src/files/file-policy.js";
import { Files } from "../../../src/a2a/files/files.service.js";
import { Application } from "../../../src/application/application.js";
import { Tool } from "../../../src/components/decorators.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { type Tracked, inline } from "../../../src/index.js";
import { InMemoryFileRepository } from "../../../src/infrastructure/in-memory-file.repository.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { BearerAuthenticator } from "./bearer-authenticator.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";

export class SkuDto {
  @Text({ prompt: "the product" })
  sku!: string;
}

export class PriceDto {
  @Text({ prompt: "its price" })
  price!: string;
}

/** Reads a price: changes nothing. */
@Tool({
  name: "price-lookup-tool",
  description: "The price of a product",
  effect: "read-only",
  input: SkuDto,
  output: PriceDto,
})
export class PriceLookupTool {
  execute(input: SkuDto): Promise<PriceDto> {
    return Promise.resolve({ price: `${input.sku}: 12.50 EUR` });
  }
}

@Agent({
  name: "quote-agent",
  description: "Answers a price question",
  prompt: inline("Answer the price question; look prices up."),
  model: "moonshotai/kimi-k2.6",
  tools: [PriceLookupTool],
})
export class QuoteAgent {}

@WorkflowStart({
  name: "quote-workflow-start",
  description: "A price question",
  input: WorkflowStartTextDto,
})
export class QuoteWorkflowStart {}

@WorkflowFinish({
  name: "quote-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class QuoteWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "quote-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(QuoteWorkflowStart).toAgent(QuoteAgent).toFinish(QuoteWorkflowFinish)],
})
export class QuoteWorkflow {}

/** A direct reply with a file (#859 in a Message, #860): the quote as a text file. */
@Action({
  timeout: seconds(30),
  name: "quote-file-action",
  description: "Writes the quote as a file",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishFileDto,
  deps: [Files],
})
export class QuoteFileAction {
  constructor(private readonly a2aFiles: Files) {}

  async execute(input: {
    readonly message: Tracked<WorkflowStartTextDto>;
  }): Promise<WorkflowFinishFileDto> {
    const bytes = new TextEncoder().encode(`quote for ${input.message.text}`);
    return {
      file: await this.a2aFiles.save({ bytes, mediaType: "text/plain", filename: "quote.txt" }),
    };
  }
}

@WorkflowStart({
  name: "quote-file-workflow-start",
  description: "A quote as a file",
  input: WorkflowStartTextDto,
})
export class QuoteFileWorkflowStart {}

@WorkflowFinish({
  name: "quote-file-workflow-finish",
  description: "The file",
  output: WorkflowFinishFileDto,
})
export class QuoteFileWorkflowFinish {}

@FilePolicy({ ttl: hours(24), name: "quote-file-policy", allowedMediaTypes: ["text/plain"] })
export class QuoteFilePolicy {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "quote-file-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  filePolicy: QuoteFilePolicy,
  flow: [
    onStart(QuoteFileWorkflowStart).toAction(QuoteFileAction).toFinish(QuoteFileWorkflowFinish),
  ],
})
export class QuoteFileWorkflow {}

/** The task skill beside it: an acknowledgement. */
@Action({
  timeout: seconds(30),
  name: "ack-action",
  description: "Acknowledges the message",
  effect: "read-only",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
})
export class AckAction {
  execute(_input: {
    readonly message: Tracked<WorkflowStartTextDto>;
  }): Promise<WorkflowFinishTextDto> {
    return Promise.resolve({ text: "acknowledged" });
  }
}

@WorkflowStart({
  name: "ack-workflow-start",
  description: "A message to acknowledge",
  input: WorkflowStartTextDto,
})
export class AckWorkflowStart {}

@WorkflowFinish({
  name: "ack-workflow-finish",
  description: "The acknowledgement",
  output: WorkflowFinishTextDto,
})
export class AckWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "ack-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(AckWorkflowStart).toAction(AckAction).toFinish(AckWorkflowFinish)],
})
export class AckWorkflow {}

@A2AEndpoint({
  name: "quotes-a2a-expose",
  version: "1.0.0",
  description: "Answers price questions at once; acknowledges messages as tasks",
  defaultSkill: QuoteWorkflowStart,
  ttl: { tasks: hours(24), messages: minutes(15) },
  skills: [
    { start: QuoteWorkflowStart, reply: A2AReply.Message },
    { start: QuoteFileWorkflowStart, reply: A2AReply.Message },
    AckWorkflowStart,
  ],
})
export class QuotesA2AExpose {}

@Application({
  name: "quotes-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [QuoteWorkflow, QuoteFileWorkflow, AckWorkflow],
  providers: [BearerAuthenticator, InMemoryFileRepository],
  endpoints: [QuotesA2AExpose],
  budgets: TEST_BUDGETS,
})
export class DirectApplication {}
