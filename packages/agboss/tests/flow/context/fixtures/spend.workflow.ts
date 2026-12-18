import { Text, WorkflowStartTextDto } from "../../../../src/dto/index.js";
import {
  Action,
  Agent,
  ExecutionContext,
  SpendRecorder,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  Ttl,
} from "../../../../src/index.js";
import { seconds, usd, type Usd, days } from "../../../../src/units/index.js";
import { onStart } from "../../../helpers/flow.js";
import { Application } from "../../../../src/application/application.js";
import {
  TEST_BUDGETS,
  TestApplicationDailyBudget,
  TestTenantDailyBudget,
} from "../../fixtures/budgets.js";
import { Budget, BudgetScope, type BudgetHandler } from "../../../../src/budgets/budget.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";

/** What the components saw (reset by `resetSpendSeen`). */
export const spendSeen = {
  /** Why each slow call's signal aborted (the reason's class name). */
  aborts: [] as string[],
  /** Whether the action's step signal was aborted when it ran. */
  actionSignalAborted: [] as boolean[],
};

/** The test's hook: called when a slow call has started waiting (its timeout runs on the clock). */
export const spendHooks: { fetchStarted?: () => void } = {};

export function resetSpendSeen(): void {
  spendSeen.aborts.length = 0;
  spendSeen.actionSignalAborted.length = 0;
  delete spendHooks.fetchStarted;
}

export class SearchDto {
  @Text({ prompt: "what to search" })
  query!: string;
}

export class ResultDto {
  @Text({ prompt: "what was found" })
  text!: string;
}

/** A paid search API (not a model): each call records its price. */
@Tool({
  name: "serp-search-tool",
  description: "Searches the web (paid)",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: SearchDto,
  output: SearchDto,
  deps: [SpendRecorder],
})
export class SerpSearchTool {
  constructor(private readonly spendRecorder: SpendRecorder) {}

  execute(input: SearchDto): Promise<SearchDto> {
    this.spendRecorder.record({ service: "serp-api", cost: usd(0.002) });
    return Promise.resolve(input);
  }
}

/** Waits on its call's signal like a fetch would; records why it was aborted. */
@Tool({
  name: "slow-fetch-tool",
  description: "Fetches slowly",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: SearchDto,
  output: SearchDto,
  timeout: seconds(0.05),
  deps: [ExecutionContext],
})
export class SlowFetchTool {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(input: SearchDto): Promise<SearchDto> {
    const { signal } = this.executionContext;
    return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => {
        const reason: unknown = signal.reason;
        spendSeen.aborts.push(reason instanceof Error ? reason.name : String(reason));
        reject(reason instanceof Error ? reason : new Error("aborted"));
      });
      if (input.query === "never") resolve(input);
      spendHooks.fetchStarted?.();
    });
  }
}

/** Pays a delivery service (not a model) and reads its step's signal. */
@Action({
  timeout: seconds(30),
  name: "ship-action",
  description: "Ships the result",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: { result: ResultDto },
  output: ResultDto,
  deps: [SpendRecorder, ExecutionContext],
})
export class ShipAction {
  constructor(
    private readonly spendRecorder: SpendRecorder,
    private readonly executionContext: ExecutionContext,
  ) {}

  execute(input: { readonly result: ResultDto }): Promise<ResultDto> {
    spendSeen.actionSignalAborted.push(this.executionContext.signal.aborted);
    this.spendRecorder.record({ service: "courier-api", cost: usd(0.003) });
    return Promise.resolve(input.result);
  }
}

@Agent({
  name: "searcher-agent",
  description: "Searches",
  prompt: inline("Search."),
  model: "test/searcher",
  tools: [SerpSearchTool, SlowFetchTool],
  input: { message: WorkflowStartTextDto },
  output: ResultDto,
})
export class SearcherAgent {}

@WorkflowStart({
  name: "spend-workflow-start",
  description: "A query",
  input: WorkflowStartTextDto,
})
export class SpendStart {}

@WorkflowFinish({ name: "shipped-workflow-finish", description: "Shipped", output: ResultDto })
export class ShippedFinish {}

const paths = [
  onStart(SpendStart)
    .toAgent(SearcherAgent)
    .toAction(ShipAction)
    .toFinish(ShippedFinish),
];

/** start → searcher (paid search) → ship (paid courier) → shipped; the test budgets ($100 an execution). */
@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "spend-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  providers: [ShipAction],
  flow: paths,
})
export class SpendWorkflow {}

@Application({
  name: "spend-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [SpendWorkflow],
  budgets: TEST_BUDGETS,
})
export class SpendApplication {}

/** The same with its own execution budget of $0.001: one paid search spends it. */
@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "tight-spend-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  providers: [ShipAction],
  flow: paths,
})
export class TightSpendWorkflow {}

@Budget({
  name: "tight-spend-execution-budget",
  scope: BudgetScope.Execution,
  workflow: TightSpendWorkflow,
})
export class TightSpendExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(0.001);
  }
}

@Application({
  name: "tight-spend-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [TightSpendWorkflow],
  budgets: [TestApplicationDailyBudget, TestTenantDailyBudget, TightSpendExecutionBudget],
})
export class TightSpendApplication {}
