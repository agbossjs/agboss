import { Bool, Text, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Action,
  Channel,
  ChannelOutcome,
  ExternalTask,
  PauseRespondent,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { days, hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { gate } from "./fenced-effect.workflow.js";

/**
 * #1863 — an order paid for (undone by a refund), then shipped behind the gate of `fenced-effect.workflow.ts`: an operator
 * parks the tree while it waits there, with the refund open. The refund answers at once, or hangs until a test lets it go.
 */

export const refunds = {
  begun: [] as string[],
  sent: [] as string[],
  shipped: [] as string[],
  /** What the coming refunds wait for; none: they answer at once. */
  hang: undefined as Promise<void> | undefined,
  /** What the coming refunds fail with. */
  failWith: undefined as Error | undefined,
};

export function resetRefunds(): void {
  refunds.begun.length = 0;
  refunds.sent.length = 0;
  refunds.shipped.length = 0;
  refunds.hang = undefined;
  refunds.failWith = undefined;
}

/** The coming refunds hang until the returned call. */
export function hangRefunds(): () => void {
  let letGo = (): void => undefined;
  refunds.hang = new Promise((resolve) => {
    letGo = resolve;
  });
  return () => {
    letGo();
  };
}

export class PaymentDto {
  @Text({ prompt: "the payment's id" })
  paymentId!: string;
}

@Action({
  timeout: hours(1),
  name: "refund-parked-order-action",
  description: "Sends the refund",
  effect: "idempotent",
  input: { payment: PaymentDto },
})
export class RefundParkedOrderAction {
  async execute({ payment }: { readonly payment: Tracked<PaymentDto> }): Promise<void> {
    refunds.begun.push(payment.paymentId);
    await refunds.hang;
    if (refunds.failWith !== undefined) throw refunds.failWith;
    refunds.sent.push(payment.paymentId);
  }
}

@Action({
  timeout: hours(1),
  name: "pay-parked-order-action",
  description: "Pays for the order; its undo refunds it",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { message: WorkflowStartTextDto },
  output: PaymentDto,
  compensateWith: RefundParkedOrderAction,
})
export class PayParkedOrderAction {
  execute({ message }: { readonly message: Tracked<WorkflowStartTextDto> }): Promise<PaymentDto> {
    return Promise.resolve({ paymentId: `payment-${message.text}` });
  }
}

@Action({
  timeout: hours(1),
  name: "ship-parked-order-action",
  description: "Ships the order, once the gate is open",
  effect: "read-only",
  input: { payment: PaymentDto },
  output: PaymentDto,
})
export class ShipParkedOrderAction {
  async execute({ payment }: { readonly payment: Tracked<PaymentDto> }): Promise<PaymentDto> {
    await gate("before");
    refunds.shipped.push(payment.paymentId);
    return { paymentId: payment.paymentId };
  }
}

@WorkflowStart({
  name: "parked-order-workflow-start",
  description: "An order",
  input: WorkflowStartTextDto,
})
export class ParkedOrderStart {}

@WorkflowFinish({
  name: "parked-order-workflow-finish",
  description: "Shipped",
  output: PaymentDto,
})
export class ParkedOrderFinish {}

@Workflow({
  name: "parked-order-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(ParkedOrderStart)
      .toAction(PayParkedOrderAction)
      .toAction(ShipParkedOrderAction)
      .toFinish(ParkedOrderFinish),
  ],
})
export class ParkedOrderWorkflow {}

export class ReviewDto {
  @Bool({ prompt: "whether the order goes on" })
  approved!: boolean;
}

@ExternalTask({
  name: "review-order-external-task",
  description: "Asks a person about the order",
  input: PaymentDto,
  output: ReviewDto,
  respondent: PauseRespondent.Delegate,
  timeout: days(365),
})
export class ReviewOrderTask {}

/** Nobody is sent anything: the question waits. */
@Channel({
  name: "review-order-channel",
  description: "Waits for the answer",
  target: ReviewOrderTask,
  ttl: days(1),
})
export class ReviewOrderChannel {
  send(): Promise<ChannelOutcome<ReviewOrderTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@WorkflowStart({
  name: "reviewed-order-workflow-start",
  description: "An order a person looks at",
  input: WorkflowStartTextDto,
})
export class ReviewedOrderStart {}

@WorkflowFinish({
  name: "reviewed-order-workflow-finish",
  description: "Looked at",
  output: ReviewDto,
})
export class ReviewedOrderFinish {}

/** Paid for, then paused for a person's answer: the refund is open while it waits. */
@Workflow({
  name: "reviewed-order-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(ReviewedOrderStart)
      .toAction(PayParkedOrderAction)
      .toExternalTask(ReviewOrderTask)
      .toFinish(ReviewedOrderFinish),
  ],
})
export class ReviewedOrderWorkflow {}

const declared = {
  version: "1.0.0",
  workflows: [ParkedOrderWorkflow, ReviewedOrderWorkflow],
  providers: [ReviewOrderChannel],
  budgets: TEST_BUDGETS,
};

@Application({ name: "parked-order-application", ...declared })
export class ParkedOrderApplication {}

@Application({
  name: "parked-order-sqlite-application",
  ...declared,
  storage: sqliteTestStorage(),
})
export class ParkedOrderSqliteApplication {}

@WorkflowStart({
  name: "unrelated-workflow-start",
  description: "A message",
  input: WorkflowStartTextDto,
})
export class UnrelatedStart {}

@WorkflowStart({
  name: "unrelated-second-workflow-start",
  description: "A message",
  input: WorkflowStartTextDto,
})
export class UnrelatedSecondStart {}

@WorkflowFinish({
  name: "unrelated-workflow-finish",
  description: "Noted",
  output: PaymentDto,
})
export class UnrelatedFinish {}

@Action({
  timeout: hours(1),
  name: "note-message-action",
  description: "Notes the message; nothing to undo",
  effect: "read-only",
  input: { message: WorkflowStartTextDto },
  output: PaymentDto,
})
export class NoteMessageAction {
  execute({ message }: { readonly message: Tracked<WorkflowStartTextDto> }): Promise<PaymentDto> {
    return Promise.resolve({ paymentId: message.text });
  }
}

@Workflow({
  name: "unrelated-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(UnrelatedStart) // nothing here has an undo
      .toAction(NoteMessageAction)
      .toFinish(UnrelatedFinish),
  ],
})
export class UnrelatedWorkflow {}

@Workflow({
  name: "unrelated-second-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(UnrelatedSecondStart) // nothing here has an undo
      .toAction(NoteMessageAction)
      .toFinish(UnrelatedFinish),
  ],
})
export class UnrelatedSecondWorkflow {}

const unrelated = { version: "1.0.0", budgets: TEST_BUDGETS };

/** On the same database without the order's workflows: another application, or this one after a deploy that removed them. */
@Application({
  name: "unrelated-application",
  ...unrelated,
  workflows: [UnrelatedWorkflow],
  storage: sqliteTestStorage(),
})
export class UnrelatedApplication {}

@Application({
  name: "unrelated-pair-application",
  ...unrelated,
  workflows: [UnrelatedWorkflow, UnrelatedSecondWorkflow],
  storage: sqliteTestStorage(),
})
export class UnrelatedPairApplication {}
