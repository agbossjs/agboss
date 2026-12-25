import {
  Agent,
  Budget,
  BudgetPeriod,
  BudgetScope,
  SqliteCostLedgerRepository,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  type BudgetHandler,
} from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../../src/dto/index.js";
import {
  CircuitBreakerPolicy,
  ModelCost,
  ModelFailure,
  ModelProvider,
  OpenAiCompatibleDriver,
  PromptCaching,
  RateLimitPolicy,
  Reasoning,
  RetryPolicy,
} from "../../../../src/models/index.js";
import { days, minutes, seconds, usd, type Usd } from "../../../../src/units/index.js";
import { TestApplicationDailyBudget, TestExecutionBudget } from "../../../flow/fixtures/budgets.js";
import { onStart } from "../../../helpers/flow.js";
import { sqliteTestStorage } from "../../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/** One call of the stub's ten input and five output tokens: two cents. */
const TWO_CENTS = { inputPerMillion: usd(1000), outputPerMillion: usd(2000) };

/** Twenty calls at once: a shadow is shed from the sixteenth. */
@ModelProvider({
  name: "mirrored-model-provider",
  description: "A provider with a plan of twenty concurrent calls",
  driver: OpenAiCompatibleDriver({ baseUrl: "http://mirrored.test/v1" }),
  timeout: seconds(30),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromPrices({
    "mirrored/live": TWO_CENTS,
    "mirrored/shadow-one": TWO_CENTS,
    "mirrored/shadow-two": TWO_CENTS,
    "mirrored/shadow-three": TWO_CENTS,
  }),
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
  retryPolicy: RetryPolicy.fixed({
    maxAttempts: 3,
    delay: seconds(1),
    retryOn: [ModelFailure.RateLimited],
  }),
  rateLimitPolicy: RateLimitPolicy.of({ maxConcurrentCalls: 20 }),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({
    failureThreshold: 2,
    failureWindow: minutes(1),
    openDuration: seconds(30),
  }),
})
export class MirroredModelProvider {}

/** What a customer pays for in a day: ten cents, five calls. */
@Budget({
  name: "mirrored-tenant-budget",
  scope: BudgetScope.Tenant,
  period: BudgetPeriod.Day,
})
export class TightTenantBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(0.1);
  }
}

@WorkflowStart({
  name: "mirrored-workflow-start",
  description: "A question",
  input: WorkflowStartTextDto,
})
export class MirroredStart {}

@WorkflowFinish({
  name: "mirrored-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
class MirroredFinish {}

@Agent({
  name: "mirrored-agent",
  description: "Answers",
  prompt: inline("Answer."),
  model: "mirrored/live",
})
export class MirroredAgent {}

@Workflow({
  name: "mirrored-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { temperature: 0, maxTokens: 100 } },
  flow: [onStart(MirroredStart).toAgent(MirroredAgent).toFinish(MirroredFinish)],
})
class MirroredWorkflow {}

const MIRRORED = {
  version: "1.0.0",
  workflows: [MirroredWorkflow],
  providers: [MirroredModelProvider],
  modelProvider: MirroredModelProvider,
  budgets: [TestApplicationDailyBudget, TightTenantBudget, TestExecutionBudget],
};

/** `config/` has a profile per shadow variant: `one`, `two`, `three`, each on a model of its own. */
@Application({
  name: "mirrored-application",
  ...MIRRORED,
})
export class MirroredApplication {}

/** The same on one ledger file for every instance: the default ledger is each instance's own. */
@Application({
  name: "ledgered-mirrored-application",
  storage: sqliteTestStorage({ only: [SqliteCostLedgerRepository] }),
  ...MIRRORED,
})
export class LedgeredMirroredApplication {}
