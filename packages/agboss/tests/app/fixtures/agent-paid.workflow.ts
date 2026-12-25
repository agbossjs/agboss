import {
  Action,
  Agent,
  Application,
  Idempotency,
  inline,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../src/index.js";
import { Text, WorkflowStartTextDto } from "../../../src/dto/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { OwnerToolApproval } from "../../flow/fixtures/owner-approval.fixture.js";
import { onStart } from "../../helpers/flow.js";
import { Window1Memory } from "../../helpers/window-memory.js";

/** An agent's tool pays, a later step with an undo is given that payment again, and then all fails (#1621). */

/** What was really done, in order. */
export const done: string[] = [];

const paidOnce = (idempotency: Idempotency) =>
  idempotency.runOnce({
    name: "charge",
    key: "charge:o7",
    fingerprint: { orderId: "o7" },
    ttl: days(30),
    execute: () => {
      done.push("charge");
      return { id: "o7" };
    },
  });

class OrderDto {
  @Text({ prompt: "the order" }) orderId!: string;
}
export class PaidDto {
  @Text() status!: string;
}

@Tool({
  name: "paying-tool",
  description: "Pays the order",
  effect: "idempotent",
  input: OrderDto,
  output: PaidDto,
  deps: [Idempotency],
})
export class PayingTool {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(_order: OrderDto): Promise<PaidDto> {
    await paidOnce(this.idempotency);
    return { status: "paid" };
  }
}

@Tool({
  name: "asking-tool",
  description: "Waits for an approval",
  effect: "read-only",
  approval: OwnerToolApproval,
  input: OrderDto,
  output: PaidDto,
})
export class AskingTool {
  execute(_order: OrderDto): Promise<PaidDto> {
    return Promise.resolve({ status: "approved" });
  }
}

@Agent({
  name: "paying-agent",
  description: "Pays the order",
  prompt: inline("Pay the order."),
  tools: [PayingTool, AskingTool],
  output: PaidDto,
  model: "test/payer",
})
export class PayingAgent {}

const base = {
  effect: "idempotent",
  timeout: seconds(60),
  input: { request: WorkflowStartTextDto },
} as const;

@Action({ ...base, name: "repay-action", description: "Refunds", deps: [Idempotency] })
class RepayAction {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(_input: { request: WorkflowStartTextDto }): Promise<void> {
    await this.idempotency.runOnce({
      name: "refund",
      ttl: days(30),
      execute: () => {
        done.push("refund");
        return {};
      },
    });
  }
}

@Action({
  ...base,
  name: "paid-again-action",
  description: "Pays the order, or finds it paid",
  deps: [Idempotency],
  compensateWith: RepayAction,
})
class PaidAgainAction {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(_input: { request: WorkflowStartTextDto }): Promise<void> {
    await paidOnce(this.idempotency);
  }
}

@Action({ ...base, effect: "read-only", name: "sold-out-action", description: "Fails" })
class SoldOutAction {
  execute(_input: { request: WorkflowStartTextDto }): Promise<void> {
    return Promise.reject(new Error("sold out"));
  }
}

@WorkflowStart({ name: "agent-paid-workflow-start", description: "Order", input: WorkflowStartTextDto })
export class AgentPaidStart {}
@WorkflowFinish({ name: "agent-paid-workflow-finish", description: "Done", output: PaidDto })
class AgentPaidFinish {}

@Workflow({
  name: "agent-paid-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: {
    actions: { timeout: hours(1) },
    models: { maxTokens: 100, temperature: 0 },
    tools: { maxToolCalls: 4 },
  },
  memory: Window1Memory,
  flow: [onStart(AgentPaidStart)
    .toAgent(PayingAgent)
    .toAction(PaidAgainAction)
    .toAction(SoldOutAction)
    .toFinish(AgentPaidFinish)],
})
class AgentPaidWorkflow {}

@Application({
  name: "agent-paid-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [AgentPaidWorkflow],
  budgets: TEST_BUDGETS,
})
export class AgentPaidApplication {}
