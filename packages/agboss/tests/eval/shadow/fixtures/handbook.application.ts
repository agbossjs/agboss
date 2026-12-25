// A shadow replay's knowledge base (#1477): an agent whose handbook is read before its first model call and searched by its
// tool with a filter. `handbookApplicationOf` builds production and a candidate that retrieves in another way; the provider
// answers with the passages it was shown.
import {
  Agent,
  Application,
  PiiKind,
  PiiPolicy,
  SqliteExecutionHistoryRepository,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
} from "../../../../src/index.js";
import type { Class } from "../../../../src/components/injection.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../../src/dto/index.js";
import {
  ModelCost,
  ModelProvider,
  ModelProviderMessageRole,
  type ModelProviderHandler,
  type ModelProviderRequest,
  type ModelProviderResponse,
} from "../../../../src/models/index.js";
import { Rag, RagScope, RagSource } from "../../../../src/rag/index.js";
import type { RagRetrieval, RagRetrieveOptions } from "../../../../src/rag/types.js";
import { days, hours, minutes, seconds, usd } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { onStart } from "../../../helpers/flow.js";
import { sqliteTestStorage } from "../../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/** What a search of the handbook's tool narrows by. */
export type HandbookFilter = Readonly<Record<string, unknown>>;

/** How an application retrieves; what production does is `{}`. */
export interface HandbookSearch {
  readonly topK?: number;
  readonly scope?: RagScope;
  readonly scopeId?: string;
  readonly filter?: HandbookFilter;
  /** The handbook is read by a child workflow of the one that starts. */
  readonly inChild?: boolean;
}

const USAGE = { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 };

/** The tool once, when the message asks for it, then an answer. */
@ModelProvider({
  name: "handbook-model-provider",
  description: "Asks the handbook's tool once, then answers",
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromPrices({
    "handbook/model": { inputPerMillion: usd(1), outputPerMillion: usd(1) },
  }),
})
export class HandbookModelProvider implements ModelProviderHandler {
  complete({ messages }: ModelProviderRequest): Promise<ModelProviderResponse> {
    const hasResult = messages.some((one) => one.role === ModelProviderMessageRole.Tool);
    const wantsTool = messages.some((one) => one.text.includes("search the handbook"));
    if (!wantsTool || hasResult) return Promise.resolve({ text: "answered", usage: USAGE });
    const call = { id: "call-1", name: "handbook-tool", arguments: { text: "holidays" } };
    return Promise.resolve({ text: "", toolCalls: [call], usage: USAGE });
  }
}

@PiiPolicy({
  name: "handbook-email-pii-policy",
  description: "Tokenizes addresses",
  rules: [PiiKind.Email.tokenize()],
})
export class HandbookEmailPiiPolicy {}

export class HandbookQueryDto {
  @Text({ prompt: "what to look for" })
  text!: string;
}

export function handbookApplicationOf(search: HandbookSearch = {}): {
  readonly HandbookApplication: Class;
  readonly HandbookStart: Class;
  readonly HandbookAgent: Class;
} {
  const { topK = 2, scope = RagScope.Custom, scopeId = "sales", filter } = search;

  @Rag({ name: "handbook-rag", description: "The handbook", scope, topK })
  class HandbookRag extends RagSource<HandbookFilter> {
    protected retrieve(query: string, options: RagRetrieveOptions<HandbookFilter>): RagRetrieval {
      const text = `${options.scopeId ?? "all"} on ${query}`;
      return {
        results: Array.from({ length: options.topK }, (_, index) => ({
          text: `${text} #${String(index)}`,
          source: "handbook.md",
        })),
      };
    }

    override resolveScope(): string {
      return scopeId;
    }
  }

  @Tool({
    name: "handbook-tool",
    description: "Searches the handbook",
    effect: "read-only",
    input: HandbookQueryDto,
    output: WorkflowFinishTextDto,
    deps: [HandbookRag],
  })
  class HandbookTool {
    constructor(private readonly handbook: HandbookRag) {}

    async execute({ text }: HandbookQueryDto): Promise<WorkflowFinishTextDto> {
      const found = await this.handbook.search(text, {
        ...(filter === undefined ? {} : { filter }),
      });
      return { text: found.results.map((one) => one.text).join("\n") };
    }
  }

  @Agent({
    name: "handbook-agent",
    description: "Answers from the handbook",
    prompt: inline("Answer from the handbook."),
    model: "handbook/model",
    input: { message: WorkflowStartTextDto },
    rag: [HandbookRag],
    tools: [HandbookTool],
  })
  class HandbookAgent {}

  @WorkflowStart({
    name: "handbook-workflow-start",
    description: "A question",
    input: WorkflowStartTextDto,
  })
  class HandbookStart {}

  @WorkflowFinish({
    name: "handbook-workflow-finish",
    description: "The answer",
    output: WorkflowFinishTextDto,
  })
  class HandbookFinish {}

  @Workflow({
    name: "handbook-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    defaults: { models: { maxTokens: 1000 }, tools: { maxToolCalls: 3 } },
    flow: [onStart(HandbookStart).toAgent(HandbookAgent).toFinish(HandbookFinish)],
  })
  class HandbookWorkflow {}

  @WorkflowStart({
    name: "handbook-desk-workflow-start",
    description: "A question for the desk",
    input: WorkflowStartTextDto,
  })
  class HandbookDeskStart {}

  @WorkflowFinish({
    name: "handbook-desk-workflow-finish",
    description: "The desk's answer",
    output: WorkflowFinishTextDto,
  })
  class HandbookDeskFinish {}

  @Workflow({
    name: "handbook-desk-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    defaults: { models: { maxTokens: 1000 }, tools: { maxToolCalls: 3 } },
    flow: [onStart(HandbookDeskStart).toWorkflow(HandbookWorkflow).toFinish(HandbookDeskFinish)],
  })
  class HandbookDeskWorkflow {}

  @Application({
    name: "handbook-application",
    modelProvider: HandbookModelProvider,
    providers: [HandbookModelProvider],
    version: "1.0.0",
    storage: sqliteTestStorage({
      only: [SqliteExecutionHistoryRepository],
      pii: { secret: "HANDBOOK_PII_SECRET", previous: "HANDBOOK_PREVIOUS_PII_SECRET" },
    }),
    workflows: search.inChild === true ? [HandbookDeskWorkflow] : [HandbookWorkflow],
    piiPolicies: [HandbookEmailPiiPolicy],
    budgets: TEST_BUDGETS,
    retention: { executionRecords: hours(24) },
  })
  class HandbookApplication {}

  return {
    HandbookApplication,
    HandbookAgent,
    HandbookStart: search.inChild === true ? HandbookDeskStart : HandbookStart,
  };
}
