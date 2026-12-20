import { KeyText } from "../../../../src/dto/index.js";
import {
  Action,
  ExternalTask,
  Injectable,
  type OnStop,
  PauseRespondent,
  Idempotency,
  OutboundRecovery,
  Reconciliation,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { onStart, toAction } from "../../../helpers/flow.js";
import { days, hours, minutes, seconds } from "../../../../src/units/index.js";

/**
 * #1623 — the crash-recovery helper's shop: an order reserved by `Idempotency.runOnce`, charged
 * through a fake payment provider by `Idempotency.sendOnce` (a permanent lookup reconciles), then
 * confirmed. The provider and the effects live outside the instances, as a real one would; a
 * sabotage test turns on one bug at a time: a receipt sent outside any fence, a lookup that answers
 * "not executed" after the charge happened, an undo whose refund is not fenced.
 */

export class OrderDto {
  @KeyText() orderId!: string;
}

export class ReservationDto {
  @KeyText() reservationId!: string;
}

export class ChargeDto {
  @KeyText() chargeId!: string;
}

/** The provider and the side effects every instance sees; `record` is the scenario's counter. */
export const chaosWorld = {
  charges: new Map<string, string>(),
  record: (_key: string): void => undefined,
  bugs: { unfencedReceipt: false, brokenReconcile: false, unfencedRefund: false },
};

export function resetChaosWorld(record: (key: string) => void): void {
  chaosWorld.charges.clear();
  chaosWorld.record = record;
}

export function resetChaosBugs(): void {
  chaosWorld.bugs = { unfencedReceipt: false, brokenReconcile: false, unfencedRefund: false };
}

/** The order was declined after its reservation: its side path releases it. */
export class OrderDeclinedError extends Error {}

const step = { timeout: seconds(10), effect: "idempotent" as const, deps: [Idempotency] as const };

@Action({
  ...step,
  name: "chaos-reserve-order-action",
  description: "Reserves",
  input: { order: OrderDto },
  output: ReservationDto,
})
export class ReserveOrderAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { readonly order: OrderDto }): Promise<ReservationDto> {
    const outcome = await this.idempotency.runOnce({
      name: "reserve",
      ttl: hours(1),
      execute: () => {
        chaosWorld.record(`reserve:${input.order.orderId}`);
        return { reservationId: `r-${input.order.orderId}` };
      },
    });
    return outcome.result;
  }
}

@Action({
  ...step,
  name: "chaos-charge-order-action",
  description: "Charges",
  input: { order: OrderDto, reservation: ReservationDto },
  output: ChargeDto,
})
export class ChargeOrderAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { readonly order: OrderDto }): Promise<ChargeDto> {
    const { orderId } = input.order;
    // the sabotage: a receipt mailed on every run of the step, no fence around it
    if (chaosWorld.bugs.unfencedReceipt) chaosWorld.record(`receipt:${orderId}`);
    const outcome = await this.idempotency.sendOnce({
      name: "charge",
      target: "fake-provider",
      request: { orderId },
      timeout: minutes(1),
      ttl: hours(1),
      send: (call): { chargeId: string } => {
        chaosWorld.record(`charge:${orderId}`);
        chaosWorld.charges.set(call.idempotencyKey, `c-${orderId}`);
        return { chargeId: `c-${orderId}` };
      },
      recovery: OutboundRecovery.permanentLookup((lookup) => {
        const found = chaosWorld.charges.get(lookup.idempotencyKey);
        // the sabotage: the lookup says "not executed" though the provider charged
        if (found === undefined || chaosWorld.bugs.brokenReconcile)
          return Reconciliation.notExecuted();
        return Reconciliation.completed({ chargeId: found });
      }),
    });
    return outcome.result;
  }
}

@Action({
  ...step,
  effect: "read-only",
  deps: [],
  name: "chaos-confirm-order-action",
  description: "Confirms",
  input: { charge: ChargeDto },
  output: ChargeDto,
})
export class ConfirmOrderAction {
  execute(input: { readonly charge: ChargeDto }): Promise<ChargeDto> {
    return Promise.resolve({ chargeId: input.charge.chargeId });
  }
}

@WorkflowStart({ name: "chaos-order-workflow-start", description: "An order", input: OrderDto })
export class OrderWorkflowStart {}

@WorkflowFinish({
  name: "chaos-order-paid-workflow-finish",
  description: "Paid",
  output: ChargeDto,
})
export class OrderPaidWorkflowFinish {}

@Workflow({
  name: "chaos-order-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(OrderWorkflowStart)
      .toAction(ReserveOrderAction)
      .toAction(ChargeOrderAction)
      .toAction(ConfirmOrderAction)
      .toFinish(OrderPaidWorkflowFinish),
  ],
})
export class OrderWorkflow {}

/** Refunds the reservation, its effect fenced — unless the sabotage mails it outside the fence. */
@Action({
  ...step,
  name: "chaos-release-order-action",
  description: "Releases",
  input: { reservation: ReservationDto },
})
export class ReleaseOrderAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { readonly reservation: ReservationDto }): Promise<void> {
    const { reservationId } = input.reservation;
    if (chaosWorld.bugs.unfencedRefund) chaosWorld.record(`refund-mail:${reservationId}`);
    await this.idempotency.runOnce({
      name: "release",
      ttl: hours(1),
      execute: () => {
        chaosWorld.record(`release:${reservationId}`);
        return { released: reservationId };
      },
    });
  }
}

@Action({
  ...step,
  effect: "read-only",
  deps: [],
  name: "chaos-decline-order-action",
  description: "Declines",
  input: { order: OrderDto },
})
export class DeclineOrderAction {
  execute(): Promise<void> {
    return Promise.reject(new OrderDeclinedError("declined"));
  }
}

@Action({
  ...step,
  name: "chaos-hold-order-action",
  description: "Reserves, undone by a release",
  input: { order: OrderDto },
  output: ReservationDto,
  compensateWith: ReleaseOrderAction,
})
export class HoldOrderAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { readonly order: OrderDto }): Promise<ReservationDto> {
    const outcome = await this.idempotency.runOnce({
      name: "hold",
      ttl: hours(1),
      execute: () => ({ reservationId: `h-${input.order.orderId}` }),
    });
    return outcome.result;
  }
}

@WorkflowStart({
  name: "chaos-decline-workflow-start",
  description: "An order to decline",
  input: OrderDto,
})
export class DeclineWorkflowStart {}

@WorkflowFinish({
  name: "chaos-order-declined-workflow-finish",
  description: "Declined",
  output: OrderDto,
})
export class OrderDeclinedWorkflowFinish {}

@Workflow({
  name: "chaos-decline-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(DeclineWorkflowStart)
      .toAction(HoldOrderAction)
      .toAction(DeclineOrderAction)
      .onError(
        OrderDeclinedError,
        toAction(ReleaseOrderAction).toFinish(OrderDeclinedWorkflowFinish),
      )
      .toFinish(OrderDeclinedWorkflowFinish),
  ],
})
export class DeclineWorkflow {}

/** Nothing protected: a run of it reaches no seam. */
@Action({
  ...step,
  effect: "read-only",
  deps: [],
  name: "chaos-look-order-action",
  description: "Looks",
  input: { order: OrderDto },
  output: ChargeDto,
})
export class LookOrderAction {
  execute(input: { readonly order: OrderDto }): Promise<ChargeDto> {
    return Promise.resolve({ chargeId: `none-${input.order.orderId}` });
  }
}

@WorkflowStart({
  name: "chaos-look-workflow-start",
  description: "An order to look at",
  input: OrderDto,
})
export class LookWorkflowStart {}

@Workflow({
  name: "chaos-look-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(LookWorkflowStart).toAction(LookOrderAction).toFinish(OrderPaidWorkflowFinish)],
})
export class LookWorkflow {}

export class QuestionDto {
  @KeyText() question!: string;
}

export class ReplyDto {
  @KeyText() reply!: string;
}

/** Asks the owner after the reservation: the tree rests there, on either instance. */
@ExternalTask({
  name: "chaos-confirm-external-task",
  description: "Asks the owner to confirm",
  input: QuestionDto,
  output: ReplyDto,
  respondent: PauseRespondent.Owner,
  timeout: hours(1),
})
export class ChaosConfirmExternalTask {}

@Action({
  ...step,
  effect: "read-only",
  deps: [],
  name: "chaos-ask-action",
  description: "Writes the question",
  input: { reservation: ReservationDto },
  output: QuestionDto,
})
export class AskAction {
  execute(input: { readonly reservation: ReservationDto }): Promise<QuestionDto> {
    return Promise.resolve({ question: input.reservation.reservationId });
  }
}

@WorkflowStart({
  name: "chaos-pause-workflow-start",
  description: "An order to confirm",
  input: OrderDto,
})
export class PauseWorkflowStart {}

@WorkflowFinish({
  name: "chaos-confirmed-workflow-finish",
  description: "Confirmed",
  output: ReplyDto,
})
export class ConfirmedWorkflowFinish {}

@Workflow({
  name: "chaos-pause-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PauseWorkflowStart)
      .toAction(ReserveOrderAction)
      .toAction(AskAction)
      .toExternalTask(ChaosConfirmExternalTask)
      .toFinish(ConfirmedWorkflowFinish),
  ],
})
export class PauseWorkflow {}

/** How often an instance of the application was stopped: each closed run stops its two. */
export const chaosStops = { count: 0 };

/** A service each instance creates at start and stops at its close. */
@Injectable({ effect: "pure" })
export class ChaosStopCounter implements OnStop {
  onStop(): void {
    chaosStops.count += 1;
  }
}

@Application({
  name: "chaos-shop-application",
  version: "1.0.0",
  workflows: [OrderWorkflow, DeclineWorkflow, LookWorkflow, PauseWorkflow],
  providers: [ChaosStopCounter],
  budgets: TEST_BUDGETS,
})
export class ChaosShopApplication {}
