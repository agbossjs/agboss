import {
  Agent,
  Injectable,
  SpendRecorder,
  Tool,
  Workflow,
  inline,
  Ttl,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { usd, seconds, days } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAgent } from "../../helpers/flow.js";
import { RecordingCostLedger } from "../../helpers.js";
import {
  BatchWorkflowFinish,
  BatchWorkflowStart,
  CustomerOrderConfirmationChannel,
  FinanceDeskRefundApprovalChannel,
  FinanceDeskBackupChannel,
  RefundDeskSelector,
  AutoRefundChannel,
  PauseLog,
  RefundDoneDto,
  RefundRequestDto,
  RefundTool,
  SeenPausedExecutionRepository,
  BatchAction,
} from "./pauses.workflow.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";

/**
 * #267 spend while several agent loops are paused: each branch pays for a lookup (a paid service,
 * `SpendRecorder`) before its refund pauses, so the paused execution's spend and the budget ledger
 * hold what every paused loop spent.
 */

/** What one lookup costs. */
export const LOOKUP_COST = 0.01;

/** Prices an order: a paid service, counted in the call's spend. */
@Tool({
  name: "price-order-tool",
  description: "Prices an order",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: RefundRequestDto,
  output: RefundRequestDto,
  deps: [SpendRecorder],
})
export class PriceOrderTool {
  constructor(private readonly spendRecorder: SpendRecorder) {}

  execute(input: RefundRequestDto): Promise<RefundRequestDto> {
    this.spendRecorder.record({ service: "order-api", cost: usd(LOOKUP_COST) });
    return Promise.resolve(input);
  }
}

@Agent({
  name: "priced-refund-agent",
  description: "Prices one order, then refunds it",
  prompt: inline("Price the order, then refund it."),
  model: "moonshotai/kimi-k2.6",
  tools: [PriceOrderTool, RefundTool],
  input: { request: RefundRequestDto },
  output: RefundDoneDto,
})
export class PricedRefundAgent {}

const ledgers: SeenCostLedgerRepository[] = [];

/** The application's ledger, seen by the tests: every record it counted. */
@Injectable()
export class SeenCostLedgerRepository extends RecordingCostLedger {
  constructor() {
    super();
    ledgers.push(this);
  }
}

/** The ledger of the test's latest application. */
export function costLedger(): SeenCostLedgerRepository {
  const ledger = ledgers.at(-1);
  if (ledger === undefined) throw new Error("the application has not started");
  return ledger;
}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "priced-batch-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  executionLimits: { maxSteps: 20 },
  flow: [
    onStart(BatchWorkflowStart)
      .forEachItem(toAgent(PricedRefundAgent), { takeFirst: 5, maxConcurrency: 3 })
      .join()
      .toAction(BatchAction)
      .toFinish(BatchWorkflowFinish),
  ],
})
export class PricedBatchWorkflow {}

@Application({
  name: "priced-pauses-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [PricedBatchWorkflow],
  providers: [
    FinanceDeskRefundApprovalChannel,
    FinanceDeskBackupChannel,
    RefundDeskSelector,
    AutoRefundChannel,
    CustomerOrderConfirmationChannel,
    SeenPausedExecutionRepository,
    SeenCostLedgerRepository,
  ],
  observers: [PauseLog],
  budgets: TEST_BUDGETS,
})
export class PricedPausesApplication {}
