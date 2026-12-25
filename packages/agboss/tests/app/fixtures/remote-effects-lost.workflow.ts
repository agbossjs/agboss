import { Integer, Text } from "../../../src/dto/index.js";
import {
  Action,
  ChildPlacement,
  DecidedBy,
  ExecutionContext,
  Router,
  StepError,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { ItemDto, ItemResultDto } from "../../flow/runtime/fixtures/fan-out.workflow.js";
import { onAction, onStart, toAction, toFinish } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";
import { RecordingChannel, YieldReviewerAgent } from "./remote-child-yield.workflow.js";
import {
  AfterJoinAction,
  PayAction,
  PayingWorkflow,
  PaymentDto,
  PayOneWorkflow,
  RefundPaymentAction,
  remoteEffects,
  ReportPaymentAction,
} from "./remote-effects.workflow.js";

/**
 * #1850 — queued children whose worker is lost while they pay, and which another worker runs again: after a person's
 * answer, and beside two branches, one that ends before the loss and one that ends when the test says so.
 */

const beside = {
  quick: 0,
  rounds: 0,
  slow: Promise.resolve(),
  letGo: (): void => undefined,
  fail: (): void => undefined,
};

/** How often the branch that ends at once ran. */
export const quickRuns = (): number => beside.quick;
/** Lets the slow branch end. */
export const letSlowGo = (): void => {
  beside.letGo();
};
/** Lets the slow branch fail. */
export const failSlow = (): void => {
  beside.fail();
};
export function resetBeside(): void {
  beside.quick = 0;
  beside.rounds = 0;
  beside.slow = new Promise((resolve, reject) => {
    beside.letGo = resolve;
    beside.fail = () => {
      reject(new Error("the slow branch failed"));
    };
  });
}

export class RoundDto {
  @Integer({ prompt: "the round" })
  round!: number;
  @Text({ prompt: "what it is of" })
  of!: string;
}

@Action({
  timeout: hours(1),
  name: "refund-item-action",
  description: "Refunds the item",
  effect: "idempotent",
  input: { item: ItemResultDto },
  deps: [ExecutionContext],
})
export class RefundItemAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(input: { readonly item: Tracked<ItemResultDto> }): Promise<void> {
    const { step, tenant } = this.executionContext;
    const { instanceId } = tenant.application;
    remoteEffects.refunds.push({
      paymentId: input.item.name,
      instanceId,
      key: step.idempotencyKey,
    });
    return Promise.resolve();
  }
}

@Action({
  timeout: hours(1),
  name: "pay-item-action",
  description: "Pays for the item in a branch; refunded by its undo",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: ItemResultDto,
  compensateWith: RefundItemAction,
  deps: [ExecutionContext],
})
export class PayItemAction {
  readonly #pay: PayAction;

  constructor(executionContext: ExecutionContext) {
    this.#pay = new PayAction(executionContext);
  }

  async execute(input: { readonly item: Tracked<ItemDto> }): Promise<ItemResultDto> {
    const { paymentId } = await this.#pay.execute(input);
    return { name: paymentId };
  }
}

@Action({
  timeout: hours(1),
  name: "quick-branch-action",
  description: "Ends at once",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: ItemResultDto,
})
export class QuickBranchAction {
  execute(input: { readonly item: Tracked<ItemDto> }): Promise<ItemResultDto> {
    beside.quick += 1;
    return Promise.resolve({ name: `quick-${input.item.name}` });
  }
}

@Action({
  timeout: hours(1),
  name: "slow-branch-action",
  description: "Ends when the test says so",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: ItemResultDto,
})
export class SlowBranchAction {
  async execute(input: { readonly item: Tracked<ItemDto> }): Promise<ItemResultDto> {
    await beside.slow;
    return { name: `slow-${input.item.name}` };
  }
}

@Action({
  timeout: hours(1),
  name: "pay-reviewed-action",
  description: "Pays for the reviewed item; refunded by its undo",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto, review: ItemResultDto },
  output: PaymentDto,
  compensateWith: RefundPaymentAction,
  deps: [ExecutionContext],
})
export class PayReviewedAction {
  readonly #pay: PayAction;

  constructor(executionContext: ExecutionContext) {
    this.#pay = new PayAction(executionContext);
  }

  execute(input: {
    readonly item: Tracked<ItemDto>;
    readonly review: Tracked<ItemResultDto>;
  }): Promise<PaymentDto> {
    return this.#pay.execute({ item: input.item });
  }
}

const startOf = (name: string) =>
  WorkflowStart({ name: `${name}-workflow-start`, description: "One item", input: ItemDto });
const finishOf = (name: string) =>
  WorkflowFinish({ name: `${name}-workflow-finish`, description: "Done", output: ItemResultDto });

@startOf("paying-branch")
export class PayingBranchWorkflowStart {}
@finishOf("paying-branch")
export class PayingBranchWorkflowFinish {}

/** A queued child that pays in one of three branches. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  placement: ChildPlacement.AnyWorker,
  name: "paying-branch-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PayingBranchWorkflowStart)
      .inParallel([
        toAction(PayItemAction),
        toAction(QuickBranchAction),
        toAction(SlowBranchAction),
      ])
      .join()
      .toAction(AfterJoinAction)
      .toFinish(PayingBranchWorkflowFinish),
  ],
})
export class PayingBranchWorkflow {}

@startOf("pay-branch")
export class PayBranchWorkflowStart {}
@finishOf("pay-branch")
export class PayBranchWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "pay-branch-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PayBranchWorkflowStart)
      .toWorkflow(PayingBranchWorkflow)
      .toFinish(PayBranchWorkflowFinish),
  ],
})
export class PayBranchWorkflow {}

/** One round of payments: a pass through the launch below it. */
@Action({
  timeout: hours(1),
  name: "round-action",
  description: "Begins a round",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: RoundDto,
})
export class RoundAction {
  execute(input: { readonly item: Tracked<ItemDto> }): Promise<RoundDto> {
    beside.rounds += 1;
    return Promise.resolve({ round: beside.rounds, of: input.item.name });
  }
}

/** Two rounds, then the end. */
@Router({
  name: "rounds-router",
  description: "Another round or the end",
  decidedBy: DecidedBy.Code,
  maxVisits: 2,
  input: { round: RoundDto },
  routes: [RoundAction, AfterJoinAction],
})
export class RoundsRouter {
  route(input: { readonly round: Tracked<RoundDto> }): unknown {
    return input.round.round < 2 ? RoundAction : AfterJoinAction;
  }
}

@startOf("paying-rounds")
export class PayingRoundsWorkflowStart {}
@finishOf("paying-rounds")
export class PayingRoundsWorkflowFinish {}

/** A queued child that visits one launch twice, a payment in it each time. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  placement: ChildPlacement.AnyWorker,
  name: "paying-rounds-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PayingRoundsWorkflowStart)
      .toAction(RoundAction),
    onAction(RoundAction)
      .inParallel([toAction(PayItemAction), toAction(QuickBranchAction)])
      .join()
      .toRouter(RoundsRouter)
      .onRoute(toAction(RoundAction))
      .onRoute(toAction(AfterJoinAction)
        .toFinish(PayingRoundsWorkflowFinish)),
  ],
})
export class PayingRoundsWorkflow {}

@startOf("pay-rounds")
export class PayRoundsWorkflowStart {}
@finishOf("pay-rounds")
export class PayRoundsWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "pay-rounds-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PayRoundsWorkflowStart)
      .toWorkflow(PayingRoundsWorkflow)
      .toFinish(PayRoundsWorkflowFinish),
  ],
})
export class PayRoundsWorkflow {}

@startOf("paying-handled")
export class PayingHandledWorkflowStart {}
@finishOf("paying-handled")
export class PayingHandledWorkflowFinish {}
@WorkflowFinish({
  name: "paying-handled-failed-workflow-finish",
  description: "The item, not paid for",
  output: ItemDto,
})
export class PayingHandledFailedWorkflowFinish {}

/** A queued child that takes the failure of its payment itself and ends well. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  placement: ChildPlacement.AnyWorker,
  name: "paying-handled-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PayingHandledWorkflowStart)
      .toAction(PayAction)
      .onError(StepError, toFinish(PayingHandledFailedWorkflowFinish))
      .toAction(ReportPaymentAction)
      .toFinish(PayingHandledWorkflowFinish),
  ],
})
export class PayingHandledWorkflow {}

@startOf("pay-handled")
export class PayHandledWorkflowStart {}
@finishOf("pay-handled")
export class PayHandledWorkflowFinish {}
@WorkflowFinish({
  name: "pay-handled-unpaid-workflow-finish",
  description: "The item, not paid for",
  output: ItemDto,
})
export class PayHandledUnpaidWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "pay-handled-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PayHandledWorkflowStart)
      .toWorkflow(PayingHandledWorkflow)
      .onFinish(PayingHandledWorkflowFinish, toFinish(PayHandledWorkflowFinish))
      .onFinish(PayingHandledFailedWorkflowFinish, toFinish(PayHandledUnpaidWorkflowFinish)),
  ],
})
export class PayHandledWorkflow {}

@startOf("pay-caught")
export class PayCaughtWorkflowStart {}
@finishOf("pay-caught")
export class PayCaughtWorkflowFinish {}
@WorkflowFinish({
  name: "pay-caught-failed-workflow-finish",
  description: "The item, after its child failed",
  output: ItemDto,
})
export class PayCaughtFailedWorkflowFinish {}

/** The paying child's failure leads its parent to another finish. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "pay-caught-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PayCaughtWorkflowStart)
      .toWorkflow(PayingWorkflow)
      .onError(StepError, toFinish(PayCaughtFailedWorkflowFinish))
      .toFinish(PayCaughtWorkflowFinish),
  ],
})
export class PayCaughtWorkflow {}

@startOf("paying-reviewed")
export class PayingReviewedWorkflowStart {}
@finishOf("paying-reviewed")
export class PayingReviewedWorkflowFinish {}

/** A queued child that asks a person, then pays. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  placement: ChildPlacement.AnyWorker,
  name: "paying-reviewed-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PayingReviewedWorkflowStart)
      .toAgent(YieldReviewerAgent)
      .toAction(PayReviewedAction)
      .toAction(ReportPaymentAction)
      .toFinish(PayingReviewedWorkflowFinish),
  ],
})
export class PayingReviewedWorkflow {}

@startOf("pay-reviewed")
export class PayReviewedWorkflowStart {}
@finishOf("pay-reviewed")
export class PayReviewedWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "pay-reviewed-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PayReviewedWorkflowStart)
      .toWorkflow(PayingReviewedWorkflow)
      .toFinish(PayReviewedWorkflowFinish),
  ],
})
export class PayReviewedWorkflow {}

@Application({
  name: "lost-effects-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [
    ...[PayOneWorkflow, PayBranchWorkflow, PayCaughtWorkflow],
    ...[PayReviewedWorkflow, PayRoundsWorkflow, PayHandledWorkflow],
  ],
  channels: [RecordingChannel],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(1) },
  executionLimits: { compensationTimeout: seconds(30) },
})
export class LostEffectsApplication {}
