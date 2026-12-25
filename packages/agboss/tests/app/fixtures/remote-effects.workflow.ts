import { StepError } from "../../../src/core/error-families/step-errors.js";
import { Text } from "../../../src/dto/index.js";
import {
  Action,
  ChildPlacement,
  ExecutionContext,
  listOf,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { ItemDto, ItemResultDto } from "../../flow/runtime/fixtures/fan-out.workflow.js";
import { onStart, toAction, toFinish, toWorkflow } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";

/**
 * #1850 — a tree whose queued child pays on another instance while the tree ends: cancelled, or left by a failed
 * join. The payment is the test's: it is told when one began, with the step's signal, and decides how it ends. What
 * was paid and refunded, and where, is kept.
 */

export class PaymentDto {
  @Text({ prompt: "the payment" })
  paymentId!: string;
}

/** One payment under way: the step's signal, the instance it runs on, and its end. */
export interface PaymentRun {
  readonly instanceId: string;
  readonly signal: AbortSignal;
  /** The money moved: the action returns its payment. */
  readonly pay: () => void;
  /** Nothing was paid: the action throws. */
  readonly refuse: () => void;
}

export const remoteEffects = {
  payments: [] as PaymentRun[],
  /** The payments that moved money, by instance. */
  paid: [] as string[],
  refunds: [] as {
    readonly paymentId: string;
    readonly instanceId: string;
    readonly key: string;
  }[],
  /** Whether the provider refuses every refund: it is called, and nothing goes back. */
  isRefundRefused: false,
  /** Whether a refund does not come back until `returnRefunds`: whoever waits for it hangs. */
  isRefundStuck: false,
};

/** The refunds that did not come back. */
const stuck: (() => void)[] = [];

/** Lets the stuck refunds come back, so that the instances that wait for them can close. */
export const returnRefunds = (): void => {
  for (const comeBack of stuck.splice(0)) comeBack();
};

const sibling = { failed: Promise.resolve(), fail: (): void => undefined };

/** Lets the branch beside the paying child fail. */
export const failSibling = (): void => {
  sibling.fail();
};

export function resetRemoteEffects(): void {
  remoteEffects.payments.length = 0;
  remoteEffects.paid.length = 0;
  remoteEffects.refunds.length = 0;
  remoteEffects.isRefundRefused = false;
  remoteEffects.isRefundStuck = false;
  stuck.length = 0;
  sibling.failed = new Promise((resolve) => {
    sibling.fail = resolve;
  });
}

@Action({
  timeout: hours(1),
  name: "refund-payment-action",
  description: "Refunds the payment",
  effect: "idempotent",
  input: { payment: PaymentDto },
  deps: [ExecutionContext],
})
export class RefundPaymentAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(input: { readonly payment: Tracked<PaymentDto> }): Promise<void> {
    const { step, tenant } = this.executionContext;
    const { instanceId } = tenant.application;
    const { paymentId } = input.payment;
    // the provider's side counts every call it gets, keyed or not
    remoteEffects.refunds.push({ paymentId, instanceId, key: step.idempotencyKey });
    if (remoteEffects.isRefundStuck) return new Promise((resolve) => void stuck.push(resolve));
    return remoteEffects.isRefundRefused
      ? Promise.reject(new Error("the refund was refused"))
      : Promise.resolve();
  }
}

@Action({
  timeout: hours(1),
  name: "pay-action",
  description: "Pays for the item; refunded by its undo",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: PaymentDto,
  compensateWith: RefundPaymentAction,
  deps: [ExecutionContext],
})
export class PayAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(input: { readonly item: Tracked<ItemDto> }): Promise<PaymentDto> {
    const { signal, tenant } = this.executionContext;
    const { instanceId } = tenant.application;
    const paymentId = `payment-${input.item.name}`;
    return new Promise((resolve, reject) => {
      remoteEffects.payments.push({
        instanceId,
        signal,
        pay: () => {
          remoteEffects.paid.push(instanceId);
          resolve({ paymentId });
        },
        refuse: () => {
          reject(new Error("the payment was refused"));
        },
      });
    });
  }
}

@Action({
  timeout: hours(1),
  name: "report-payment-action",
  description: "Reports the payment",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { payment: PaymentDto },
  output: ItemResultDto,
})
export class ReportPaymentAction {
  execute(input: { readonly payment: Tracked<PaymentDto> }): Promise<ItemResultDto> {
    return Promise.resolve({ name: input.payment.paymentId });
  }
}

@Action({
  timeout: hours(1),
  name: "report-item-action",
  description: "Reports the item",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: ItemResultDto,
})
export class ReportItemAction {
  execute(input: { readonly item: Tracked<ItemDto> }): Promise<ItemResultDto> {
    return Promise.resolve({ name: input.item.name });
  }
}

@Action({
  timeout: hours(1),
  name: "failing-sibling-action",
  description: "Fails when the test says so",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: ItemResultDto,
})
export class FailingSiblingAction {
  async execute(input: { readonly item: Tracked<ItemDto> }): Promise<ItemResultDto> {
    await sibling.failed;
    throw new Error(`the sibling of ${input.item.name} failed`);
  }
}

@Action({
  timeout: hours(1),
  name: "after-join-action",
  description: "Runs only when the join succeeded",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { items: listOf(ItemResultDto) },
  output: ItemResultDto,
})
export class AfterJoinAction {
  execute(input: { readonly items: readonly Tracked<ItemResultDto>[] }): Promise<ItemResultDto> {
    return Promise.resolve({ name: input.items.map((item) => item.name)
      .join(", ") });
  }
}

const startOf = (name: string) =>
  WorkflowStart({ name: `${name}-workflow-start`, description: "One item", input: ItemDto });
const finishOf = (name: string) =>
  WorkflowFinish({ name: `${name}-workflow-finish`, description: "Done", output: ItemResultDto });

@startOf("paying")
export class PayingWorkflowStart {}
@finishOf("paying")
export class PayingWorkflowFinish {}

/** The child that pays, on whichever instance claims it. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  placement: ChildPlacement.AnyWorker,
  name: "paying-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PayingWorkflowStart)
      .toAction(PayAction)
      .toAction(ReportPaymentAction)
      .toFinish(PayingWorkflowFinish),
  ],
})
export class PayingWorkflow {}

@startOf("pay-one")
export class PayOneWorkflowStart {}
@finishOf("pay-one")
export class PayOneWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "pay-one-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(PayOneWorkflowStart)
    .toWorkflow(PayingWorkflow)
    .toFinish(PayOneWorkflowFinish)],
})
export class PayOneWorkflow {}

@startOf("between")
export class BetweenWorkflowStart {}
@finishOf("between")
export class BetweenWorkflowFinish {}

/** A queued child whose own child pays, queued too. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  placement: ChildPlacement.AnyWorker,
  name: "between-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(BetweenWorkflowStart)
    .toWorkflow(PayingWorkflow)
    .toFinish(BetweenWorkflowFinish)],
})
export class BetweenWorkflow {}

@startOf("pay-below")
export class PayBelowWorkflowStart {}
@finishOf("pay-below")
export class PayBelowWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "pay-below-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PayBelowWorkflowStart)
      .toWorkflow(BetweenWorkflow)
      .toFinish(PayBelowWorkflowFinish),
  ],
})
export class PayBelowWorkflow {}

@startOf("paying-here")
export class PayingHereWorkflowStart {}
@finishOf("paying-here")
export class PayingHereWorkflowFinish {}

/** The child that pays, in the process of the step that launches it. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  placement: ChildPlacement.CurrentProcess,
  name: "paying-here-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PayingHereWorkflowStart)
      .toAction(PayAction)
      .toAction(ReportPaymentAction)
      .toFinish(PayingHereWorkflowFinish),
  ],
})
export class PayingHereWorkflow {}

@startOf("worker")
export class WorkerWorkflowStart {}
@finishOf("worker")
export class WorkerWorkflowFinish {}

/** A queued child whose own child pays in the worker's process. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  placement: ChildPlacement.AnyWorker,
  name: "worker-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(WorkerWorkflowStart)
      .toWorkflow(PayingHereWorkflow)
      .toFinish(WorkerWorkflowFinish),
  ],
})
export class WorkerWorkflow {}

@startOf("pay-within")
export class PayWithinWorkflowStart {}
@finishOf("pay-within")
export class PayWithinWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "pay-within-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PayWithinWorkflowStart)
      .toWorkflow(WorkerWorkflow)
      .toFinish(PayWithinWorkflowFinish),
  ],
})
export class PayWithinWorkflow {}

@startOf("pay-beside")
export class PayBesideWorkflowStart {}
@finishOf("pay-beside")
export class PayBesideWorkflowFinish {}
@WorkflowFinish({
  name: "pay-beside-failed-workflow-finish",
  description: "The item, after its join failed",
  output: ItemDto,
})
export class PayBesideFailedWorkflowFinish {}

/** The paying child beside a branch that fails: the join fails, and the tree goes on to a finish. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "pay-beside-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PayBesideWorkflowStart)
      .inParallel([toWorkflow(PayingWorkflow), toAction(FailingSiblingAction)])
      .join()
      .onError(StepError, toFinish(PayBesideFailedWorkflowFinish))
      .toAction(AfterJoinAction)
      .toFinish(PayBesideWorkflowFinish),
  ],
})
export class PayBesideWorkflow {}

@startOf("pay-beside-below")
export class PayBesideBelowWorkflowStart {}
@finishOf("pay-beside-below")
export class PayBesideBelowWorkflowFinish {}
@WorkflowFinish({
  name: "pay-beside-below-failed-workflow-finish",
  description: "The item, after its join failed",
  output: ItemDto,
})
export class PayBesideBelowFailedWorkflowFinish {}

/** A queued child whose own child pays, beside a branch that fails. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "pay-beside-below-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PayBesideBelowWorkflowStart)
      .inParallel([toWorkflow(BetweenWorkflow), toAction(FailingSiblingAction)])
      .join()
      .onError(StepError, toFinish(PayBesideBelowFailedWorkflowFinish))
      .toAction(AfterJoinAction)
      .toFinish(PayBesideBelowWorkflowFinish),
  ],
})
export class PayBesideBelowWorkflow {}

@startOf("report-one")
export class ReportOneWorkflowStart {}
@finishOf("report-one")
export class ReportOneWorkflowFinish {}

/** One step that ends at once. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "report-one-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(ReportOneWorkflowStart)
      .toAction(ReportItemAction)
      .toFinish(ReportOneWorkflowFinish),
  ],
})
export class ReportOneWorkflow {}

/** The same payments where every instance has one step slot. */
@Application({
  name: "narrow-effects-application",
  version: "1.0.0",
  workflows: [PayBesideWorkflow, ReportOneWorkflow],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(1) },
  executionLimits: { maxConcurrentSteps: 1, compensationTimeout: seconds(30) },
})
export class NarrowEffectsApplication {}

@Application({
  name: "remote-effects-application",
  version: "1.0.0",
  workflows: [
    ...[PayOneWorkflow, PayBelowWorkflow, PayWithinWorkflow],
    ...[PayBesideWorkflow, PayBesideBelowWorkflow],
  ],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(1) },
  executionLimits: { compensationTimeout: seconds(30) },
})
export class RemoteEffectsApplication {}

/** The same payments in an application that keeps no history of its executions. */
@Application({
  name: "unkept-effects-application",
  version: "1.0.0",
  workflows: [PayOneWorkflow],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
  executionLimits: { compensationTimeout: seconds(30) },
})
export class UnkeptEffectsApplication {}
