// `agboss test <workflow> --fuzz | --chaos` fixture (#1625): two workflows no test covers — one whose action protects
// its effect with `Idempotency.runOnce`, one that reaches no seam — and one the application does not run
import {
  Action,
  Application,
  Budget,
  BudgetPeriod,
  BudgetScope,
  Idempotency,
  onStart,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "@agboss/core";
import { KeyText } from "@agboss/core/dto";
import { days, hours, seconds, usd, type Usd } from "@agboss/core/units";

export class PayDto {
  @KeyText({ maxLength: 24 }) orderId!: string;
}

@Action({
  name: "pay-order-action",
  description: "Pays",
  input: { order: PayDto },
  output: PayDto,
  timeout: seconds(10),
  effect: "idempotent",
  deps: [Idempotency],
})
export class PayOrderAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { readonly order: PayDto }): Promise<PayDto> {
    // the stream itself: vitest takes `console` before it gets there
    process.stdout.write("printed by the action\n");
    if (process.env.PROVE_BROKEN_CLIENT === "1") throw new TypeError("no payment client");
    const { result } = await this.idempotency.runOnce({
      name: "pay",
      ttl: hours(1),
      execute: () => ({ orderId: input.order.orderId }),
    });
    return result;
  }
}

@WorkflowStart({ name: "pay-workflow-start", description: "An order", input: PayDto })
export class PayWorkflowStart {}

@WorkflowFinish({ name: "paid-workflow-finish", description: "Paid", output: PayDto })
export class PaidWorkflowFinish {}

@WorkflowStart({ name: "look-workflow-start", description: "A question", input: PayDto })
export class LookWorkflowStart {}

@WorkflowFinish({ name: "looked-workflow-finish", description: "Told", output: PayDto })
export class LookedWorkflowFinish {}

const settings = {
  version: "1.0.0",
  defaults: { models: { maxTokens: 1000 } },
  runTtl: days(7),
  historyTtl: Ttl.Forever,
} as const;

@Workflow({
  ...settings,
  name: "pay-workflow",
  flow: [onStart(PayWorkflowStart).toAction(PayOrderAction).toFinish(PaidWorkflowFinish)],
})
export class PayWorkflow {}

@Workflow({
  ...settings,
  name: "look-workflow",
  flow: [onStart(LookWorkflowStart).toFinish(LookedWorkflowFinish)],
})
export class LookWorkflow {}

@Workflow({
  ...settings,
  name: "spare-workflow",
  flow: [onStart(LookWorkflowStart).toFinish(LookedWorkflowFinish)],
})
export class SpareWorkflow {}

@Budget({ name: "pay-day-budget", scope: BudgetScope.Application, period: BudgetPeriod.Day })
export class PayDayBudget {
  maxSpend(): Usd {
    return usd(10);
  }
}

@Budget({ name: "pay-execution-budget", scope: BudgetScope.Execution })
export class PayExecutionBudget {
  maxSpend(): Usd {
    return usd(1);
  }
}

@Application({
  name: "pay-application",
  version: "1.0.0",
  workflows: [PayWorkflow, LookWorkflow],
  budgets: [PayDayBudget, PayExecutionBudget],
})
export class PayApplication {}
