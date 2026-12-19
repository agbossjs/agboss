import { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { onStart, skip, toAction, toAgent, toRouter } from "../../../src/flow/builder.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { DecidedBy, Router } from "../../../src/flow/decorators/router.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { listOf, optional } from "../../../src/flow/dto-wrappers.js";
import type { InputOf, OutputOf, RouterAnswerOf } from "../../../src/flow/generated-types.js";
import type { ActionHandler, RouterHandler } from "../../../src/flow/handlers.js";
import { WorkflowStartTextDto } from "./dtos.js";
import { CompanyDto, CustomerReplyDto, LoyaltyOfferDto, OrderStatusDto } from "./data-dtos.js";
import {
  ArticleDraftDto,
  CompanyCheckDto,
  PaymentDto,
  RankingDto,
  RefundPolicyDto,
  ScreeningFailedDto,
} from "./launch-dtos.js";
import { CritiqueDto, PlanDto, ResearchDto } from "./review-dtos.js";
import { inline, Ttl } from "../../../src/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { TestDecisionsModelProvider } from "../../../src/testing/test-model-provider.js";
import { seconds, days } from "../../../src/units/index.js";

/**
 * #273 — the issue's four launches, each a workflow of its own: different agents (a repeated one),
 * one agent per item of a list, parallel actions without output, and a model router deciding who
 * is launched; plus a code router's launch. They pass the analyser; their runtime is #273 PR 2.
 */

// ── different agents, wait for all ──

@WorkflowStart({
  name: "research-workflow-start",
  description: "What to write about",
  input: WorkflowStartTextDto,
})
export class ResearchWorkflowStart {}

@Agent({
  name: "planner-agent",
  description: "Plans the article",
  prompt: inline("Plan the article."),
  model: "moonshotai/kimi-k2.6",
  input: {
    message: WorkflowStartTextDto,
  },
  output: PlanDto,
})
export class PlannerAgent {}

@Agent({
  name: "plan-researcher-agent",
  description: "Researches the plan",
  prompt: inline("Research the plan."),
  model: "moonshotai/kimi-k2.6",
  input: {
    plan: PlanDto,
  },
  output: ResearchDto,
})
export class PlanResearcherAgent {}

@Agent({
  name: "critic-agent",
  description: "Criticises the plan",
  prompt: inline("Criticise the plan."),
  model: "moonshotai/kimi-k2.6",
  input: {
    plan: PlanDto,
  },
  output: CritiqueDto,
})
export class CriticAgent {}

@Agent({
  name: "article-writer-agent",
  description: "Writes the article from the plan, the research and the critiques",
  prompt: inline("Write the article."),
  model: "moonshotai/kimi-k2.6",
  input: {
    plan: PlanDto,
    research: ResearchDto,
    critiques: listOf(CritiqueDto), // the two CriticAgent copies
  },
  output: ArticleDraftDto,
})
export class ArticleWriterAgent {}

@WorkflowFinish({
  name: "article-draft-workflow-finish",
  description: "The article",
  output: ArticleDraftDto,
})
export class ArticleDraftWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "research-workflow",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ResearchWorkflowStart)
      .toAgent(PlannerAgent)
      .inParallel([toAgent(PlanResearcherAgent), toAgent(CriticAgent), toAgent(CriticAgent)], {
        maxConcurrency: 3,
      })
      .join()
      .toAgent(ArticleWriterAgent)
      .toFinish(ArticleDraftWorkflowFinish),
  ],
})
export class ResearchWorkflow {}

// ── one agent per item of a list ──

@WorkflowStart({
  name: "screening-workflow-start",
  description: "Which companies to look for",
  input: WorkflowStartTextDto,
})
export class ScreeningWorkflowStart {}

@Agent({
  name: "screening-agent",
  description: "Finds the companies",
  prompt: inline("Find the companies."),
  model: "moonshotai/kimi-k2.6",
  input: {
    message: WorkflowStartTextDto,
  },
  output: listOf(CompanyDto),
})
export class ScreeningAgent {}

@Agent({
  name: "company-audit-agent",
  description: "Checks one company",
  prompt: inline("Check the company."),
  model: "moonshotai/kimi-k2.6",
  input: {
    company: CompanyDto, // the item of this run
  },
  output: CompanyCheckDto,
})
export class CompanyAuditAgent {}

@Agent({
  name: "ranker-agent",
  description: "Ranks the checked companies",
  prompt: inline("Rank the companies."),
  model: "moonshotai/kimi-k2.6",
  input: {
    checks: listOf(CompanyCheckDto), // one per item
  },
  output: RankingDto,
})
export class RankerAgent {}

@Action({
  timeout: seconds(30),
  name: "notify-operator-action",
  description: "Tells the operator the screening stopped",
  effect: "read-only",
  input: {
    companies: listOf(CompanyDto),
  },
  output: ScreeningFailedDto,
})
export class NotifyOperatorAction implements ActionHandler<NotifyOperatorAction> {
  execute(input: InputOf<NotifyOperatorAction>): Promise<OutputOf<NotifyOperatorAction>> {
    return Promise.resolve({ reason: `stopped after ${String(input.companies.length)} companies` });
  }
}

@WorkflowFinish({
  name: "ranking-workflow-finish",
  description: "The ranking",
  output: RankingDto,
})
export class RankingWorkflowFinish {}

@WorkflowFinish({
  name: "screening-failed-workflow-finish",
  description: "Why the screening stopped",
  output: ScreeningFailedDto,
})
export class ScreeningFailedWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "screening-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ScreeningWorkflowStart)
      .toAgent(ScreeningAgent)
      .forEachItem(toAgent(CompanyAuditAgent), { takeFirst: 50, maxConcurrency: 3 })
      .join()
      .onError(LimitError, toAction(NotifyOperatorAction)
        .toFinish(ScreeningFailedWorkflowFinish))
      .toAgent(RankerAgent)
      .toFinish(RankingWorkflowFinish),
  ],
  // the worst case (50 items) takes 52 steps: the default (agents + routers + actions + external tasks) × 3 cannot hold it
  // (#273 S68 f); 9 stops a long list, into the join's handler
  executionLimits: { maxSteps: 9 },
})
export class ScreeningWorkflow {}

// ── parallel actions without output ──

@WorkflowStart({
  name: "checkout-workflow-start",
  description: "The order to pay",
  input: WorkflowStartTextDto,
})
export class CheckoutWorkflowStart {}

@Action({
  timeout: seconds(30),
  name: "charge-payment-action",
  description: "Charges the order",
  effect: "read-only",
  input: {
    message: WorkflowStartTextDto,
  },
  output: PaymentDto,
})
export class ChargePaymentAction implements ActionHandler<ChargePaymentAction> {
  execute(input: InputOf<ChargePaymentAction>): Promise<OutputOf<ChargePaymentAction>> {
    return Promise.resolve({ paymentId: input.message.text, amount: 1 });
  }
}

@Action({
  timeout: seconds(30),
  name: "send-receipt-action",
  description: "Sends the receipt",
  effect: "read-only",
  input: {
    payment: PaymentDto,
  },
})
export class SendReceiptAction implements ActionHandler<SendReceiptAction> {
  async execute(input: InputOf<SendReceiptAction>): Promise<void> {
    await Promise.resolve(input.payment.paymentId);
  }
}

@Action({
  timeout: seconds(30),
  name: "update-crm-action",
  description: "Records the payment in the CRM",
  effect: "read-only",
  input: {
    payment: PaymentDto,
  },
})
export class UpdateCrmAction implements ActionHandler<UpdateCrmAction> {
  async execute(input: InputOf<UpdateCrmAction>): Promise<void> {
    await Promise.resolve(input.payment.paymentId);
  }
}

@Action({
  timeout: seconds(30),
  name: "reserve-goods-action",
  description: "Reserves the goods",
  effect: "read-only",
  input: {
    payment: PaymentDto,
  },
})
export class ReserveGoodsAction implements ActionHandler<ReserveGoodsAction> {
  async execute(input: InputOf<ReserveGoodsAction>): Promise<void> {
    await Promise.resolve(input.payment.paymentId);
  }
}

@WorkflowFinish({
  name: "payment-workflow-finish",
  description: "The payment",
  output: PaymentDto,
})
export class PaymentWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "checkout-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(CheckoutWorkflowStart)
      .toAction(ChargePaymentAction)
      .inParallel(
        [toAction(SendReceiptAction), toAction(UpdateCrmAction), toAction(ReserveGoodsAction)],
        { maxConcurrency: 3 },
      )
      .join() // three side effects without output: nothing to name
      .toFinish(PaymentWorkflowFinish), // reads PaymentDto from the path
  ],
})
export class CheckoutWorkflow {}

// ── a model router decides who is launched; the policies are in its routes ──

@WorkflowStart({
  name: "help-desk-workflow-start",
  description: "A customer's message",
  input: WorkflowStartTextDto,
})
export class HelpDeskWorkflowStart {}

@Agent({
  name: "order-lookup-agent",
  description: "Looks the order up",
  prompt: inline("Look the order up."),
  model: "moonshotai/kimi-k2.6",
  input: {
    message: WorkflowStartTextDto,
  },
  output: OrderStatusDto,
})
export class OrderLookupAgent {}

@Agent({
  name: "refund-policy-agent",
  description: "Reads the refund policy",
  prompt: inline("Quote the refund policy."),
  model: "moonshotai/kimi-k2.6",
  input: {
    message: WorkflowStartTextDto,
  },
  output: RefundPolicyDto,
})
export class RefundPolicyAgent {}

@Agent({
  name: "loyalty-offer-agent",
  description: "Finds an offer for the customer",
  prompt: inline("Find an offer."),
  model: "moonshotai/kimi-k2.6",
  input: {
    message: WorkflowStartTextDto,
  },
  output: LoyaltyOfferDto,
})
export class LoyaltyOfferAgent {}

@Router({
  name: "help-desk-router",
  description: "Picks everyone needed for the customer's message",
  decidedBy: DecidedBy.Model,
  model: "typesafe/jev-1.13",
  modelProvider: TestDecisionsModelProvider,
  prompt: inline("Pick everyone needed for the customer's message."),
  input: {
    message: WorkflowStartTextDto,
  },
  routes: [{ target: RefundPolicyAgent, prompt: "The message is about returns" }],
})
export class HelpDeskRouter {}

@Agent({
  name: "answer-agent",
  description: "Writes the reply from the branches' results",
  prompt: inline("Write the reply."),
  model: "moonshotai/kimi-k2.6",
  input: {
    message: WorkflowStartTextDto,
    order: OrderStatusDto,
    refund: optional(RefundPolicyDto), // OnDemand — may not launch
    loyalty: optional(LoyaltyOfferDto), // Skip — may drop out
  },
  output: CustomerReplyDto,
})
export class AnswerAgent {}

@WorkflowFinish({
  name: "help-desk-workflow-finish",
  description: "The reply",
  output: CustomerReplyDto,
})
export class HelpDeskWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "help-desk-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(HelpDeskWorkflowStart)
      .inParallel([
        toAgent(OrderLookupAgent),
        toAgent(LoyaltyOfferAgent)
          .onError(StepError, skip()),
        toRouter(HelpDeskRouter)
          .chooseMany([toAgent(RefundPolicyAgent)]),
      ])
      .join()
      .toAgent(AnswerAgent)
      .toFinish(HelpDeskWorkflowFinish),
  ],
})
export class HelpDeskWorkflow {}

// ── a code router: route() returns the OnDemand agents to launch ──

@WorkflowStart({
  name: "offers-workflow-start",
  description: "A customer's message",
  input: WorkflowStartTextDto,
})
export class OffersWorkflowStart {}

@Router({
  name: "offers-router",
  description: "Adds an offer when the customer is loyal",
  decidedBy: DecidedBy.Code,
  input: {
    message: WorkflowStartTextDto,
  },
  routes: [LoyaltyOfferAgent],
})
export class OffersRouter implements RouterHandler<OffersRouter> {
  route(input: InputOf<OffersRouter>): RouterAnswerOf<OffersRouter> {
    return input.message.text.includes("loyal") ? [LoyaltyOfferAgent] : [];
  }
}

@Agent({
  name: "offers-answer-agent",
  description: "Answers with the policy and maybe an offer",
  prompt: inline("Answer."),
  model: "moonshotai/kimi-k2.6",
  input: {
    refund: RefundPolicyDto,
    loyalty: optional(LoyaltyOfferDto),
  },
  output: CustomerReplyDto,
})
export class OffersAnswerAgent {}

@WorkflowFinish({
  name: "offers-workflow-finish",
  description: "The reply",
  output: CustomerReplyDto,
})
export class OffersWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "offers-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(OffersWorkflowStart)
      .inParallel([
        toAgent(RefundPolicyAgent),
        toRouter(OffersRouter)
          .chooseMany([toAgent(LoyaltyOfferAgent)]),
      ])
      .join()
      .toAgent(OffersAnswerAgent)
      .toFinish(OffersWorkflowFinish),
  ],
})
export class OffersWorkflow {}
