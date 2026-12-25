import {
  Action,
  Idempotency,
  OutboundRecovery,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { days, hours, minutes } from "../../../src/units/index.js";
import { ItemDto } from "../../flow/runtime/fixtures/fan-out.workflow.js";
import { onStart } from "../../helpers/flow.js";
import { isDeclined, PaymentGateway } from "./payment-gateway.js";
import { PaymentDto, RefundPaymentAction } from "./remote-effects.workflow.js";

/**
 * #1850 — an undoable action that charges through `Idempotency.sendOnce`, and may do something of its own before: a lost run
 * that had not reached its charge says nothing by the charge a later run was refused.
 */

export const direct = {
  /** How many coming runs stop at an effect of their own, before their charge. */
  stops: 0,
  /** Lets each run that stopped there go on. */
  stopped: [] as (() => void)[],
};

export function resetDirect(): void {
  direct.stops = 0;
  direct.stopped.length = 0;
}

@Action({
  timeout: hours(1),
  name: "charge-item-action",
  description: "Charges the item through the provider; refunded by its undo",
  effect: "idempotent",
  input: { item: ItemDto },
  output: PaymentDto,
  compensateWith: RefundPaymentAction,
  deps: [Idempotency, PaymentGateway],
})
export class ChargeItemAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly paymentGateway: PaymentGateway,
  ) {}

  async execute(input: { readonly item: Tracked<ItemDto> }): Promise<PaymentDto> {
    if (direct.stops > 0) {
      direct.stops -= 1;
      await new Promise<void>((resolve) => direct.stopped.push(resolve));
    }
    const { result } = await this.idempotency.sendOnce({
      name: "charge",
      target: "payments",
      operation: "charge",
      request: { orderId: input.item.name, amountUsd: 10 },
      send: (call) => this.paymentGateway.charge(call),
      timeout: minutes(2),
      ttl: hours(48),
      isDefiniteFailure: isDeclined,
      recovery: OutboundRecovery.permanentLookup((call) => this.paymentGateway.reconcile(call)),
    });
    return { paymentId: result.chargeId };
  }
}

@WorkflowStart({ name: "charging-workflow-start", description: "One item", input: ItemDto })
export class ChargingWorkflowStart {}
@WorkflowFinish({ name: "charging-workflow-finish", description: "Charged", output: PaymentDto })
export class ChargingWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "charging-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(ChargingWorkflowStart)
      .toAction(ChargeItemAction)
      .toFinish(ChargingWorkflowFinish),
  ],
})
export class ChargingWorkflow {}
