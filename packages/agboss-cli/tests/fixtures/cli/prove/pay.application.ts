// `agboss test <workflow> --fuzz | --chaos` fixture (#1625): workflows no test covers — one whose action protects its
// effect with `Idempotency.runOnce`, one that reaches no seam, one whose action fails — and one the application does not run
import {
  Action,
  Application,
  Budget,
  BudgetPeriod,
  BudgetScope,
  ComponentKind,
  Idempotency,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "@agboss/core";
import { KeyText } from "@agboss/core/dto";
import { fromSource } from "@agboss/core/internal";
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
    const { result } = await this.idempotency.runOnce({
      name: "pay",
      ttl: hours(1),
      execute: () => ({ orderId: input.order.orderId }),
    });
    return result;
  }
}

@Action({
  name: "break-order-action",
  description: "Has no client",
  input: { order: PayDto },
  output: PayDto,
  timeout: seconds(10),
  effect: "idempotent",
  deps: [Idempotency],
})
export class BreakOrderAction {
  execute(): PayDto {
    throw new TypeError("no payment client");
  }
}

@WorkflowStart({ name: "break-workflow-start", description: "An order", input: PayDto })
export class BreakWorkflowStart {}

@WorkflowFinish({ name: "broken-workflow-finish", description: "Never", output: PayDto })
export class BrokenWorkflowFinish {}

@Workflow({
  version: "1.0.0",
  defaults: { models: { maxTokens: 1000 } },
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  name: "break-workflow",
  flow: [
    fromSource({ kind: ComponentKind.WorkflowStart, node: BreakWorkflowStart })
      .toAction(BreakOrderAction)
      .toFinish(BrokenWorkflowFinish),
  ],
})
export class BreakWorkflow {}

@WorkflowStart({ name: "pay-workflow-start", description: "An order", input: PayDto })
export class PayWorkflowStart {}

@WorkflowFinish({ name: "paid-workflow-finish", description: "Paid", output: PayDto })
export class PaidWorkflowFinish {}

@WorkflowStart({ name: "look-workflow-start", description: "A question", input: PayDto })
export class LookWorkflowStart {}

@WorkflowFinish({ name: "looked-workflow-finish", description: "Told", output: PayDto })
export class LookedWorkflowFinish {}

@Workflow({
  version: "1.0.0",
  defaults: { models: { maxTokens: 1000 } },
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  name: "pay-workflow",
  flow: [
    fromSource({ kind: ComponentKind.WorkflowStart, node: PayWorkflowStart })
      .toAction(PayOrderAction)
      .toFinish(PaidWorkflowFinish),
  ],
})
export class PayWorkflow {}

@Workflow({
  version: "1.0.0",
  defaults: { models: { maxTokens: 1000 } },
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  name: "look-workflow",
  flow: [
    fromSource({ kind: ComponentKind.WorkflowStart, node: LookWorkflowStart }).toFinish(
      LookedWorkflowFinish,
    ),
  ],
})
export class LookWorkflow {}

@Workflow({
  version: "1.0.0",
  defaults: { models: { maxTokens: 1000 } },
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  name: "spare-workflow",
  flow: [
    fromSource({ kind: ComponentKind.WorkflowStart, node: LookWorkflowStart }).toFinish(
      LookedWorkflowFinish,
    ),
  ],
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
  workflows: [PayWorkflow, LookWorkflow, BreakWorkflow],
  budgets: [PayDayBudget, PayExecutionBudget],
})
export class PayApplication {}
