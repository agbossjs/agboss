import type { DataMap } from "../../../src/infrastructure/data-map.js";
import { COST_LEDGER_DATA_MAP } from "../../../src/infrastructure/store-data-maps.js";
import { Application } from "../../../src/application/application.js";
import {
  Agent,
  Injectable,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  Ttl,
} from "../../../src/index.js";
import type { OnInit } from "../../../src/components/container/lifecycle.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  CostLedgerRepository,
  type CostCounter,
  type LedgerEntry,
  type BudgetLimit,
  type BudgetUsage,
} from "../../../src/infrastructure/cost-ledger.repository.js";
import { usd, type Usd, days } from "../../../src/units/index.js";
import type { UsageRecord } from "../../../src/finops/usage.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { testDefaults } from "../../helpers.js";
import { onStart } from "../../helpers/flow.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";

/**
 * #261 PR 2 — an application of two workflows: orders and refunds, each its own start; a service
 * both list (one instance for the application), and a ledger the application lists (its
 * infrastructure).
 */

/** What happened at start, in order (the tests reset it). */
export const started: string[] = [];

/** Listed by both workflows: one instance for the whole application. */
@Injectable()
export class DeskDirectoryService implements OnInit {
  constructor() {
    started.push("DeskDirectoryService.constructor");
  }

  onInit(): void {
    started.push("DeskDirectoryService.onInit");
  }
}

/** The application's cost ledger: every recorded spend kept, by the budgets it counts in. */
@Injectable()
export class RecordingCostLedgerRepository extends CostLedgerRepository {
  static readonly dataMap: DataMap = COST_LEDGER_DATA_MAP;

  readonly saved: {
    readonly budgets: readonly string[];
    readonly records: readonly UsageRecord[];
  }[] = [];

  ping(): Promise<void> {
    return Promise.resolve();
  }

  findUsageByCounter(): Promise<BudgetUsage> {
    return Promise.resolve({ spent: usd(0), tokens: 0 });
  }

  saveAll(counters: readonly CostCounter[], records: readonly LedgerEntry[]): Promise<void> {
    this.saved.push({ budgets: counters.map((counter) => counter.budget), records });
    return Promise.resolve();
  }

  deleteByMadeAtBefore(): Promise<void> {
    return Promise.resolve();
  }

  findLimitByAccount(): Promise<BudgetLimit | undefined> {
    return Promise.resolve(undefined);
  }

  saveLimit(): Promise<void> {
    return Promise.resolve();
  }
}

/** A workflow service that reads the application's ledger: it gets the listed implementation. */
@Injectable({ deps: [CostLedgerRepository] })
export class SpendReportService {
  constructor(readonly costLedgerRepository: CostLedgerRepository) {}
}

@WorkflowStart({
  name: "orders-workflow-start",
  description: "An order",
  input: WorkflowStartTextDto,
})
export class OrdersWorkflowStart {}

@WorkflowFinish({
  name: "orders-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class OrdersWorkflowFinish {}

@Agent({
  name: "orders-agent",
  description: "Answers orders",
  prompt: inline("Answer."),
  model: "test/alpha",
})
export class OrdersAgent {}

@Workflow({
  name: "orders-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: testDefaults,
  flow: [onStart(OrdersWorkflowStart).toAgent(OrdersAgent).toFinish(OrdersWorkflowFinish)],
  providers: [DeskDirectoryService, SpendReportService],
})
export class OrdersWorkflow {}

@WorkflowStart({
  name: "refunds-workflow-start",
  description: "A refund",
  input: WorkflowStartTextDto,
})
export class RefundsWorkflowStart {}

@WorkflowFinish({
  name: "refunds-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class RefundsWorkflowFinish {}

@Agent({
  name: "refunds-agent",
  description: "Answers refunds",
  prompt: inline("Answer."),
  model: "test/beta",
})
export class RefundsAgent {}

@Workflow({
  name: "refunds-workflow",
  version: "2.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: testDefaults,
  flow: [onStart(RefundsWorkflowStart).toAgent(RefundsAgent).toFinish(RefundsWorkflowFinish)],
  providers: [DeskDirectoryService],
})
export class RefundsWorkflow {}

@Application({
  name: "desks-application",
  modelProvider: TestModelProvider,
  version: "3.1.0",
  workflows: [OrdersWorkflow, RefundsWorkflow],
  providers: [RecordingCostLedgerRepository],
  budgets: TEST_BUDGETS,
})
export class DesksApplication {}

/** A third workflow opening at the orders start: a start is the door of one workflow. */
@Workflow({
  name: "orders-copy-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: testDefaults,
  flow: [onStart(OrdersWorkflowStart).toAgent(RefundsAgent).toFinish(RefundsWorkflowFinish)],
})
export class OrdersCopyWorkflow {}

@Application({
  name: "ambiguous-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [OrdersWorkflow, OrdersCopyWorkflow],
  budgets: TEST_BUDGETS,
})
export class AmbiguousApplication {}
