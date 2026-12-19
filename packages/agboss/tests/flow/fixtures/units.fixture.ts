import { Application } from "../../../src/application/application.js";
import { Injectable } from "../../../src/components/decorators.js";
import { SpendRecorder } from "../../../src/components/spend-recorder.js";
import { Integer, Text } from "../../../src/dto/index.js";
import { onStart, toAction, toFinish } from "../../../src/flow/builder.js";
import { ExecutionContext } from "../../../src/flow/context/execution-context.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { DecidedBy, Router } from "../../../src/flow/decorators/router.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { oneOf } from "../../../src/flow/dto-wrappers.js";
import type { InputOf, OutputOf, Route } from "../../../src/flow/generated-types.js";
import type { ActionHandler, RouterHandler } from "../../../src/flow/handlers.js";
import { Ttl } from "../../../src/index.js";
import { usd, seconds, days } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "./budgets.js";

/** #262 PR 3 — a quote desk for the unit runners: an action and a code router with services. */

export class QuoteRequestDto {
  @Text({ prompt: "the product" })
  product!: string;

  @Integer({ prompt: "how many" })
  quantity!: number;
}

export class QuoteDto {
  @Integer({ prompt: "the price in cents" })
  cents!: number;

  @Text({ prompt: "the step that priced it" })
  pricedBy!: string;
}

export class QuoteRefusedDto {
  @Text({ prompt: "why there is no quote" })
  reason!: string;
}

/** The price list (the I/O): replaced in the unit tests. */
@Injectable()
export class PriceListService {
  priceOf(product: string): Promise<number | undefined> {
    return Promise.reject(new Error(`the real price list was asked for ${product}`));
  }
}

@WorkflowStart({
  name: "quote-workflow-start",
  description: "A request for a quote",
  input: QuoteRequestDto,
})
export class QuoteWorkflowStart {}

@Action({
  timeout: seconds(30),
  name: "price-quote-action",
  description: "Prices the request from the price list",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: {
    request: QuoteRequestDto,
  },
  output: oneOf(QuoteDto, QuoteRefusedDto),
  deps: [ExecutionContext, SpendRecorder, PriceListService],
})
export class PriceQuoteAction implements ActionHandler<PriceQuoteAction> {
  constructor(
    private readonly executionContext: ExecutionContext,
    private readonly spendRecorder: SpendRecorder,
    private readonly priceListService: PriceListService,
  ) {}

  async execute(input: InputOf<PriceQuoteAction>): Promise<OutputOf<PriceQuoteAction>> {
    const { product, quantity } = input.request;
    const price = await this.priceListService.priceOf(product);
    this.spendRecorder.record({ service: "price-list", cost: usd(0.001) });
    if (price === undefined) return { reason: `no price for ${product}` };
    const pricedBy = this.executionContext.step.nodeId;
    return { cents: price * quantity, pricedBy };
  }
}

@WorkflowFinish({
  name: "quote-workflow-finish",
  description: "The quote",
  output: QuoteDto,
})
export class QuoteWorkflowFinish {}

@WorkflowFinish({
  name: "quote-refused-workflow-finish",
  description: "No quote",
  output: QuoteRefusedDto,
})
export class QuoteRefusedWorkflowFinish {}

@WorkflowFinish({
  name: "manual-quote-workflow-finish",
  description: "A large request, for a person",
  output: QuoteRequestDto,
})
export class ManualQuoteWorkflowFinish {}

/** Large requests go to a person; the limit comes from the price list. */
@Router({
  name: "quote-size-router",
  description: "Prices small requests, hands large ones over",
  decidedBy: DecidedBy.Code,
  input: {
    request: QuoteRequestDto,
  },
  routes: [PriceQuoteAction, ManualQuoteWorkflowFinish],
  deps: [PriceListService],
})
export class QuoteSizeRouter implements RouterHandler<QuoteSizeRouter> {
  constructor(private readonly priceListService: PriceListService) {}

  async route(input: InputOf<QuoteSizeRouter>): Promise<Route<QuoteSizeRouter>> {
    const price = await this.priceListService.priceOf(input.request.product);
    return (price ?? 0) * input.request.quantity > 10_000
      ? ManualQuoteWorkflowFinish
      : PriceQuoteAction;
  }
}

export const quotePaths = [
  onStart(QuoteWorkflowStart)
    .toRouter(QuoteSizeRouter)
    .onRoute(
      toAction(PriceQuoteAction)
        .toOneOf([
          toFinish(QuoteWorkflowFinish),
          toFinish(QuoteRefusedWorkflowFinish),
        ]),
    )
    .onRoute(toFinish(ManualQuoteWorkflowFinish)),
] as const;

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "quote-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: quotePaths,
  providers: [PriceListService],
})
export class QuoteWorkflow {}

@Application({
  name: "quote-application",
  version: "1.0.0",
  workflows: [QuoteWorkflow],
  budgets: TEST_BUDGETS,
})
export class QuoteApplication {}
