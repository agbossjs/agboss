import { Application } from "../../../src/application/application.js";
import { Integer, Text } from "../../../src/dto/index.js";
import {
  Action,
  Agent,
  inline,
  PiiAction,
  PiiKind,
  PiiPolicy,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../src/index.js";
import { Rag, RagScope, RagSource, type RagRetrieval } from "../../../src/rag/index.js";
import type { RagRetrieveOptions } from "../../../src/rag/types.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/**
 * #1621 — a workflow that searches one knowledge base in two ways: an action by the plan an agent made (its `topK` and
 * region), an agent before its first model call. Each search that reached the source is in `searched`.
 */

interface RegionFilter {
  readonly region: string;
}

/** What the source was really asked, in order. */
export const searched: {
  readonly query: string;
  readonly topK: number;
  readonly region: string | undefined;
  readonly scopeId: string | undefined;
}[] = [];

/** The desk whose passages are read (the `RagScope.Custom` id), and the accounts really looked up. */
export const desk = { id: "sales", accounts: [] as string[] };

export function resetSearches(): void {
  searched.length = 0;
  desk.id = "sales";
  desk.accounts.length = 0;
}

export class ForkTopicDto {
  @Text({ prompt: "the question" })
  topic!: string;

  @Text({ prompt: "who asks", sensitive: PiiAction.mask() })
  asker!: string;
}

export class ForkSearchPlanDto {
  @Text({ prompt: "what to look for" })
  query!: string;

  @Integer({ prompt: "how many passages" })
  limit!: number;

  @Text({ prompt: "the region" })
  region!: string;
}

export class ForkFoundDto {
  @Text({ prompt: "what was found" })
  found!: string;
}

export class ForkSearchAnswerDto {
  @Text({ prompt: "the answer" })
  answer!: string;
}

export class ForkAccountQueryDto {
  @Text({ prompt: "whose account", sensitive: PiiAction.mask() })
  holder!: string;
}

@Rag({
  name: "region-rag",
  description: "The regions' handbook",
  scope: RagScope.Custom,
  topK: 1,
  version: "1",
})
export class RegionRag extends RagSource<RegionFilter> {
  protected retrieve(query: string, options: RagRetrieveOptions<RegionFilter>): RagRetrieval {
    const region = options.filter?.region;
    searched.push({ query, topK: options.topK, region, scopeId: options.scopeId });
    const of = `${options.scopeId ?? "nobody"}/${region ?? "any"}`;
    return {
      results: Array.from({ length: options.topK }, (_, index) => ({
        source: "handbook.md",
        text: `${of} passage ${String(index + 1)}`,
      })),
    };
  }

  override resolveScope(): string {
    return desk.id;
  }
}

@Action({
  name: "search-region-action",
  description: "Searches the plan's region",
  effect: "read-only",
  timeout: hours(1),
  input: { plan: ForkSearchPlanDto },
  output: ForkFoundDto,
  deps: [RegionRag],
})
export class SearchRegionAction {
  constructor(private readonly handbook: RegionRag) {}

  async execute({ plan }: { readonly plan: ForkSearchPlanDto }): Promise<ForkFoundDto> {
    const { results } = await this.handbook.search(plan.query, {
      topK: plan.limit,
      filter: { region: plan.region },
    });
    return { found: results.map((one) => one.text).join("; ") };
  }
}

/** Its input is masked without a digest: a record cannot tell one holder from another. */
@Tool({
  name: "fork-account-tool",
  description: "Looks an account up",
  effect: "read-only",
  input: ForkAccountQueryDto,
  output: ForkFoundDto,
})
export class ForkAccountTool {
  execute({ holder }: ForkAccountQueryDto): ForkFoundDto {
    desk.accounts.push(holder);
    return { found: `account ${String(desk.accounts.length)}` };
  }
}

@Agent({
  name: "plan-search-agent",
  description: "Plans the search",
  prompt: inline("Plan the search."),
  model: "test/plan",
  input: { topic: ForkTopicDto },
  output: ForkSearchPlanDto,
})
export class PlanSearchAgent {}

@Agent({
  name: "answer-search-agent",
  description: "Answers from what was found",
  prompt: inline("Answer the question."),
  model: "test/answer",
  input: { topic: ForkTopicDto, found: ForkFoundDto },
  rag: [RegionRag],
  tools: [ForkAccountTool],
  output: ForkSearchAnswerDto,
})
export class AnswerSearchAgent {}

@WorkflowStart({ name: "fork-search-workflow-start", description: "A topic", input: ForkTopicDto })
export class ForkSearchStart {}

@WorkflowFinish({
  name: "fork-search-workflow-finish",
  description: "The answer",
  output: ForkSearchAnswerDto,
})
export class ForkSearchFinish {}

@Workflow({
  name: "fork-search-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 }, tools: { maxToolCalls: 5 } },
  flow: [
    onStart(ForkSearchStart)
      .toAgent(PlanSearchAgent)
      .toAction(SearchRegionAction)
      .toAgent(AnswerSearchAgent)
      .toFinish(ForkSearchFinish),
  ],
})
export class ForkSearchWorkflow {}

@PiiPolicy({
  name: "fork-search-pii-policy",
  description: "Hides e-mail addresses in what is stored and reported",
  rules: [PiiKind.Email.tokenize()],
})
export class ForkSearchPiiPolicy {}

@Application({
  name: "fork-search-application",
  modelProvider: TestModelProvider,
  retention: { executionRecords: hours(24) },
  version: "1.0.0",
  storage: sqliteTestStorage(),
  workflows: [ForkSearchWorkflow],
  budgets: TEST_BUDGETS,
  piiPolicies: [ForkSearchPiiPolicy],
})
export class ForkSearchApplication {}
