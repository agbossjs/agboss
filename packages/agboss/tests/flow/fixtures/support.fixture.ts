import { Agent } from "../../../src/flow/decorators/agent.js";
import { DecidedBy, Router } from "../../../src/flow/decorators/router.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { optional } from "../../../src/flow/dto-wrappers.js";
import {
  CustomerReplyDto,
  ExpertDraftDto,
  FastDraftDto,
  LoyaltyOfferDto,
  OrderStatusDto,
} from "./data-dtos.js";
import { WorkflowStartTextDto } from "./dtos.js";
import { onAction, onAgent, onStart, toAgent } from "./paths.js";
import { inline, Ttl } from "../../../src/index.js";
import { TestDecisionsModelProvider } from "../../../src/testing/test-model-provider.js";
import { seconds, days } from "../../../src/units/index.js";

/** #270 — the support desk: a router, an optional loyalty offer, a finish reading `fast` or `expert`. */

@WorkflowStart({
  name: "support-workflow-start",
  description: "A customer's message",
  input: WorkflowStartTextDto,
})
export class SupportWorkflowStart {}

@Agent({
  name: "order-agent",
  description: "Looks the customer's order up",
  prompt: inline("Look the order up."),
  model: "moonshotai/kimi-k2.6",
  input: {
    message: WorkflowStartTextDto,
  },
  output: OrderStatusDto,
})
export class OrderAgent {}

@Agent({
  name: "fast-answer-agent",
  description: "Writes a quick reply",
  prompt: inline("Reply quickly."),
  model: "moonshotai/kimi-k2.6",
  input: {
    message: WorkflowStartTextDto,
    order: OrderStatusDto,
  },
  output: FastDraftDto,
})
export class FastAnswerAgent {}

@Agent({
  name: "loyalty-agent",
  description: "Finds an offer for a loyal customer",
  prompt: inline("Find an offer."),
  model: "moonshotai/kimi-k2.6",
  input: {
    order: OrderStatusDto,
  },
  output: LoyaltyOfferDto,
})
export class LoyaltyAgent {}

@Agent({
  name: "expert-answer-agent",
  description: "Writes a careful reply",
  prompt: inline("Reply carefully."),
  model: "moonshotai/kimi-k2.6",
  input: {
    message: WorkflowStartTextDto,
    order: OrderStatusDto,
    loyalty: optional(LoyaltyOfferDto),
  },
  output: ExpertDraftDto,
})
export class ExpertAnswerAgent {}

@Action({
  timeout: seconds(30),
  name: "support-action",
  description: "The reply to the customer",
  effect: "read-only",
  input: {
    fast: optional(FastDraftDto),
    expert: optional(ExpertDraftDto),
  },
  output: CustomerReplyDto,
})
export class SupportAction {
  async execute(): Promise<CustomerReplyDto> {
    return { text: "", holdForReview: false };
  }
}

@WorkflowFinish({
  name: "support-workflow-finish",
  description: "The reply to the customer",
  output: CustomerReplyDto,
})
export class SupportWorkflowFinish {}

@Router({
  name: "answer-router",
  description: "Picks how to answer",
  decidedBy: DecidedBy.Model,
  model: "typesafe/jev-1.13",
  modelProvider: TestDecisionsModelProvider,
  input: {
    order: OrderStatusDto,
  },
  routes: [
    { target: FastAnswerAgent, prompt: "A simple question" },
    { target: LoyaltyAgent, prompt: "A loyal customer with a problem" },
    { target: ExpertAnswerAgent, prompt: "A hard question" },
  ],
})
export class AnswerRouter {}

export const supportPaths = [
  onStart(SupportWorkflowStart)
    .toAgent(OrderAgent)
    .toRouter(AnswerRouter)
    .onRoute(toAgent(FastAnswerAgent)
      .toAction(SupportAction))
    .onRoute(toAgent(LoyaltyAgent)
      .toAgent(ExpertAnswerAgent))
    .onRoute(toAgent(ExpertAnswerAgent)),
  onAgent(ExpertAnswerAgent)
    .toAction(SupportAction),
  onAction(SupportAction)
    .toFinish(SupportWorkflowFinish),
];

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "support-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: supportPaths,
})
export class SupportWorkflow {}
