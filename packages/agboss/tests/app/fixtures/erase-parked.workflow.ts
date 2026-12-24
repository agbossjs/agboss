import { Text, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Action,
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

const declared = {
  version: "1.0.0",
  workflows: [ParkedOrderWorkflow],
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
