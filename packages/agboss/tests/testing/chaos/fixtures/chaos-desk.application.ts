import { KeyText } from "../../../../src/dto/index.js";
import {
  Action,
  Agent,
  DecidedBy,
  Idempotency,
  inline,
  oneOf,
  Router,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { onAgent, onRouter, onStart, toAction, toAgent, toFinish } from "../../../helpers/flow.js";

/**
 * #1625 — a workflow nobody wrote a scenario for: an agent that answers one of two DTOs, a model router that may send
 * the ticket round again, an action with an `Idempotency` seam, and a second start that reaches none.
 */

export class TicketDto {
  @KeyText({ maxLength: 24 }) ticketId!: string;
}

export class RefundDto {
  @KeyText({ maxLength: 24 }) refundId!: string;
}

export class CreditDto {
  @KeyText({ maxLength: 24 }) creditId!: string;
}

export class SettledDto {
  @KeyText() settledId!: string;
}

@Agent({
  name: "chaos-desk-agent",
  description: "Refunds or credits",
  prompt: inline("Decide."),
  model: "test/desk",
  input: { ticket: TicketDto },
  output: oneOf(RefundDto, CreditDto),
})
export class DeskAgent {}

const step = { timeout: seconds(10), effect: "idempotent" as const, deps: [Idempotency] as const };

@Action({
  ...step,
  name: "chaos-refund-action",
  description: "Refunds",
  input: { refund: RefundDto },
  output: SettledDto,
})
export class RefundAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { readonly refund: RefundDto }): Promise<SettledDto> {
    const { result } = await this.idempotency.runOnce({
      name: "refund",
      ttl: hours(1),
      execute: () => ({ settledId: input.refund.refundId }),
    });
    return result;
  }
}

@Action({
  ...step,
  name: "chaos-credit-action",
  description: "Credits",
  input: { credit: CreditDto },
  output: SettledDto,
})
export class CreditAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { readonly credit: CreditDto }): Promise<SettledDto> {
    const { result } = await this.idempotency.runOnce({
      name: "credit",
      ttl: hours(1),
      execute: () => ({ settledId: input.credit.creditId }),
    });
    return result;
  }
}

@WorkflowStart({ name: "chaos-desk-workflow-start", description: "A ticket", input: TicketDto })
export class DeskWorkflowStart {}

@WorkflowStart({
  name: "chaos-desk-status-workflow-start",
  description: "A question about a ticket",
  input: TicketDto,
})
export class DeskStatusWorkflowStart {}

@WorkflowFinish({
  name: "chaos-settled-workflow-finish",
  description: "Settled",
  output: SettledDto,
})
export class SettledWorkflowFinish {}

@WorkflowFinish({ name: "chaos-status-workflow-finish", description: "Told", output: TicketDto })
export class StatusWorkflowFinish {}

@Router({
  name: "chaos-desk-router",
  description: "Settled, or once more",
  decidedBy: DecidedBy.Model,
  prompt: inline("Choose."),
  model: "test/desk",
  input: { settled: SettledDto },
  maxVisits: 3,
  routes: [
    { prompt: "The ticket needs another look", target: DeskAgent },
    { prompt: "The ticket is settled", target: SettledWorkflowFinish },
  ],
})
export class DeskRouter {}

@Workflow({
  name: "chaos-desk-workflow",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  defaults: { models: { maxTokens: 1000 } },
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(DeskWorkflowStart).toAgent(DeskAgent),
    onAgent(DeskAgent).toOneOf([
      toAction(RefundAction).toRouter(DeskRouter),
      toAction(CreditAction).toRouter(DeskRouter),
    ]),
    onRouter(DeskRouter).onRoute(toAgent(DeskAgent)).onRoute(toFinish(SettledWorkflowFinish)),
    onStart(DeskStatusWorkflowStart).toFinish(StatusWorkflowFinish),
  ],
})
export class DeskWorkflow {}

@Application({
  name: "chaos-desk-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [DeskWorkflow],
  budgets: TEST_BUDGETS,
})
export class ChaosDeskApplication {}
