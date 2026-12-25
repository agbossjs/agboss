/**
 * #884 — a workflow with one start per boundary an eval attempt meets: an outbound action over a billing port, an MCP
 * server and an A2A agent that only read, an action that calls out past its `deps` and swallows the failure, one that
 * reaches nothing, and an agent with a tool. Its services call the test's loopback server for real.
 */
import type { Tracer } from "@opentelemetry/api";
import { A2AAgent, A2AClient } from "../../../src/a2a/index.js";
import { McpServer } from "../../../src/components/decorators.js";
import { McpServerClient } from "../../../src/components/mcp-client.js";
import { McpTransport } from "../../../src/config/mcp-server-config.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Action,
  Agent,
  Application,
  Channel,
  ChannelOutcome,
  ExternalTask,
  Injectable,
  PauseRespondent,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
} from "../../../src/index.js";
import {
  ModelCost,
  ModelProvider,
  ModelProviderMessageRole,
  type ModelProviderHandler,
  type ModelProviderRequest,
  type ModelProviderResponse,
} from "../../../src/models/index.js";
import { Rag, RagScope, RagSource } from "../../../src/rag/index.js";
import type { RagRetrieval } from "../../../src/rag/types.js";
import { days, minutes, seconds, usd } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/** What the test's loopback server is, and what ran in the process. */
export const world = {
  url: "",
  modelUrl: "",
  local: 0,
  wrote: 0,
  tools: 0,
  fakes: [] as string[],
  /** The application's own tracer, when a test gives it one. */
  tracer: undefined as Tracer | undefined,
};

/** The port the charge goes through. */
export abstract class BillingPort {
  abstract charge(text: string): Promise<string>;
}

@Injectable({ injectAs: BillingPort, effect: "writes-external" })
export class LiveBilling extends BillingPort {
  override async charge(text: string): Promise<string> {
    await fetch(world.url, { method: "POST" });
    return `charged ${text}`;
  }
}

@Injectable({ injectAs: BillingPort, effect: "writes-external" })
export class FakeBilling extends BillingPort {
  override charge(text: string): Promise<string> {
    world.fakes.push(text);
    return Promise.resolve(`pretended ${text}`);
  }
}

const noteTools = { read_note: { input: WorkflowStartTextDto, output: WorkflowFinishTextDto } };

@McpServer({
  name: "boundary-notes",
  transport: McpTransport.Http,
  url: "http://notes.invalid/mcp",
  tools: noteTools,
  effect: "reads",
})
export class NotesServer extends McpServerClient<typeof noteTools> {}

@A2AAgent({
  name: "boundary-quotes-a2a-agent",
  url: "http://quotes.invalid",
  input: WorkflowStartTextDto,
  output: WorkflowFinishTextDto,
  effect: "reads",
})
export class QuotesAgent extends A2AClient<WorkflowStartTextDto, WorkflowFinishTextDto> {}

const step = {
  timeout: seconds(5),
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
} as const;

interface Asked {
  readonly message: { readonly text: string };
}

@Action({
  ...step,
  name: "boundary-charge-action",
  description: "Charges through the port",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  deps: [BillingPort],
})
export class ChargeAction {
  constructor(private readonly billing: BillingPort) {}

  async execute({ message }: Asked): Promise<WorkflowFinishTextDto> {
    return { text: await this.billing.charge(message.text) };
  }
}

@Action({
  ...step,
  name: "boundary-note-action",
  description: "Reads a note",
  effect: "read-only",
  deps: [NotesServer],
})
export class NoteAction {
  constructor(private readonly notes: NotesServer) {}

  async execute({ message }: Asked): Promise<WorkflowFinishTextDto> {
    return this.notes.call("read_note", { text: message.text });
  }
}

@Action({
  ...step,
  name: "boundary-quote-action",
  description: "Asks the peer",
  effect: "read-only",
  deps: [QuotesAgent],
})
export class QuoteAction {
  constructor(private readonly quotes: QuotesAgent) {}

  async execute({ message }: Asked): Promise<WorkflowFinishTextDto> {
    return this.quotes.execute({ text: message.text });
  }
}

@Action({
  ...step,
  name: "boundary-rogue-action",
  description: "Calls out past its deps and goes on whatever comes of it",
  effect: "read-only",
})
export class RogueAction {
  async execute(): Promise<WorkflowFinishTextDto> {
    const seen = await fetch(world.url).then(
      () => "reached",
      () => "swallowed",
    );
    return { text: seen };
  }
}

@Action({
  ...step,
  name: "boundary-local-action",
  description: "Reaches nothing",
  effect: "read-only",
})
export class LocalAction {
  execute({ message }: Asked): WorkflowFinishTextDto {
    world.tracer?.startSpan("a span of the application").end();
    world.local += 1;
    return { text: `local ${message.text}` };
  }
}

@Action({
  ...step,
  name: "boundary-writer-action",
  description: "Writes by a way of its own, past its deps and past the network block",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
})
export class WriterAction {
  execute(): WorkflowFinishTextDto {
    world.wrote += 1;
    return { text: "written" };
  }
}

@Tool({
  name: "boundary-lookup-tool",
  description: "Looks an order up",
  effect: "read-only",
  input: WorkflowStartTextDto,
  output: WorkflowFinishTextDto,
})
export class LookupTool {
  execute({ text }: WorkflowStartTextDto): Promise<WorkflowFinishTextDto> {
    world.tools += 1;
    return Promise.resolve({ text: `looked ${text}` });
  }
}

const usage = { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };

/** Looks up what it is asked, then answers with what the tool gave; each call asks the "model API" for real. */
@ModelProvider({
  name: "boundary-model-provider",
  description: "A scripted model",
  timeout: seconds(5),
  maxStreamDuration: minutes(1),
  cost: ModelCost.fromPrices({
    "boundary/desk": { inputPerMillion: usd(1), outputPerMillion: usd(1) },
  }),
})
export class BoundaryModelProvider implements ModelProviderHandler {
  async complete({ messages, tools }: ModelProviderRequest): Promise<ModelProviderResponse> {
    if (world.modelUrl !== "") await fetch(world.modelUrl);
    if (tools.length === 0) return { text: messages.map(({ text }) => text).join("\n"), usage };
    const results = messages.filter(({ role }) => role === ModelProviderMessageRole.Tool);
    const last = results.at(-1);
    if (last !== undefined) return { text: `Answer: ${last.text}`, usage };
    return {
      text: "",
      toolCalls: [{ id: "c1", name: "boundary-lookup-tool", arguments: { text: "7" } }],
      usage,
    };
  }
}

@Agent({
  name: "boundary-desk-agent",
  description: "Answers with the lookup",
  prompt: inline("Answer the customer."),
  model: "boundary/desk",
  input: { message: WorkflowStartTextDto },
  tools: [LookupTool],
})
export class DeskAgent {}

@Rag({
  name: "boundary-handbook-rag",
  description: "The handbook",
  scope: RagScope.Shared,
  topK: 1,
})
export class HandbookRag extends RagSource {
  protected override async retrieve(): Promise<RagRetrieval> {
    await fetch(world.url);
    return { results: [{ text: "the live handbook", source: "handbook.md" }] };
  }
}

/** Has no tool: the model answers with everything it was shown. */
@Agent({
  name: "boundary-reader-agent",
  description: "Answers from the handbook",
  prompt: inline("Answer from the handbook."),
  model: "boundary/desk",
  input: { message: WorkflowStartTextDto },
  rag: [HandbookRag],
})
export class ReaderAgent {}

@ExternalTask({
  name: "boundary-approval-external-task",
  description: "Asks a person",
  input: WorkflowStartTextDto,
  output: WorkflowFinishTextDto,
  respondent: PauseRespondent.Owner,
  timeout: days(1),
})
export class ApprovalTask {}

@Channel({
  name: "boundary-approval-channel",
  description: "Writes to the person",
  target: ApprovalTask,
  ttl: days(1),
})
export class ApprovalChannel {
  async send(): Promise<ChannelOutcome<ApprovalTask>> {
    await fetch(world.url, { method: "POST" });
    return ChannelOutcome.awaitReply();
  }
}

const start = { description: "x", input: WorkflowStartTextDto } as const;

@WorkflowStart({ name: "boundary-charge-workflow-start", ...start })
export class ChargeStart {}
@WorkflowStart({ name: "boundary-note-workflow-start", ...start })
export class NoteStart {}
@WorkflowStart({ name: "boundary-quote-workflow-start", ...start })
export class QuoteStart {}
@WorkflowStart({ name: "boundary-rogue-workflow-start", ...start })
export class RogueStart {}
@WorkflowStart({ name: "boundary-local-workflow-start", ...start })
export class LocalStart {}
@WorkflowStart({ name: "boundary-desk-workflow-start", ...start })
export class DeskStart {}

@WorkflowStart({ name: "boundary-writer-workflow-start", ...start })
export class WriterStart {}
@WorkflowStart({ name: "boundary-reader-workflow-start", ...start })
export class ReaderStart {}
@WorkflowStart({ name: "boundary-approval-workflow-start", ...start })
export class ApprovalStart {}

@WorkflowFinish({
  name: "boundary-workflow-finish",
  description: "x",
  output: WorkflowFinishTextDto,
})
export class BoundaryFinish {}

@Workflow({
  defaults: { models: { maxTokens: 100 }, actions: { timeout: seconds(5) } },
  name: "boundary-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(ChargeStart).toAction(ChargeAction).toFinish(BoundaryFinish),
    onStart(NoteStart).toAction(NoteAction).toFinish(BoundaryFinish),
    onStart(QuoteStart).toAction(QuoteAction).toFinish(BoundaryFinish),
    onStart(RogueStart).toAction(RogueAction).toFinish(BoundaryFinish),
    onStart(LocalStart).toAction(LocalAction).toFinish(BoundaryFinish),
    onStart(WriterStart).toAction(WriterAction).toFinish(BoundaryFinish),
    onStart(DeskStart).toAgent(DeskAgent).toFinish(BoundaryFinish),
    onStart(ReaderStart).toAgent(ReaderAgent).toFinish(BoundaryFinish),
    onStart(ApprovalStart).toExternalTask(ApprovalTask).toFinish(BoundaryFinish),
  ],
})
export class BoundaryWorkflow {}

@Application({
  name: "eval-boundary-application",
  version: "1.0.0",
  workflows: [BoundaryWorkflow],
  modelProvider: BoundaryModelProvider,
  providers: [BoundaryModelProvider],
  channels: [ApprovalChannel],
  services: [LiveBilling],
  storage: sqliteTestStorage({ pii: { secret: "BOUNDARY_PII_SECRET" } }),
  budgets: TEST_BUDGETS,
})
export class BoundaryApplication {}
