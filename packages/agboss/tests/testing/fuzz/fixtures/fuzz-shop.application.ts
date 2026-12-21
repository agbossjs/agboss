import { Bool, Integer, KeyText, List, Nested } from "../../../../src/dto/index.js";
import {
  Action,
  Agent,
  DecidedBy,
  Router,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  oneOf,
  listOf,
  Ttl,
} from "../../../../src/index.js";
import { LimitError } from "../../../../src/core/error-families/limit-errors.js";
import { Application } from "../../../../src/application/application.js";
import { FencedEffectRepository } from "../../../../src/infrastructure/fenced-effect.repository.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { onStart, toAction, toFinish } from "../../../helpers/flow.js";
import { days, seconds } from "../../../../src/units/index.js";

/**
 * #1623 — the path fuzzer's shop: an agent's `oneOf` branches, a code router's routes, a step's
 * `.onError`, undoable actions (`compensateWith`), a per-item launch with a strict `maxItems` and a
 * join that fails on a branch's error (its finished branches undone, newest first).
 */

export class LineDto {
  @KeyText({ maxLength: 16 }) sku!: string;
  @Integer({ min: 1, max: 9 }) quantity!: number;
}

export class OrderDto {
  @KeyText({ maxLength: 24 }) orderId!: string;
  @Integer({ min: 1, max: 500 }) amount!: number;
}

export class SmallOrderDto {
  @KeyText({ maxLength: 24 }) smallId!: string;
  @Integer({ min: 1, max: 100 }) amount!: number;
}

export class LargeOrderDto {
  @KeyText({ maxLength: 24 }) largeId!: string;
  @Bool() needsReview!: boolean;
  @List(LineDto, { minItems: 1, maxItems: 4 }) lines!: LineDto[];
}

export class ReservationDto {
  @KeyText() reservationId!: string;
}

export class ChargeDto {
  @KeyText() chargeId!: string;
  @Integer({ min: 0, max: 100 }) score!: number;
}

export class ParcelDto {
  @KeyText() parcelId!: string;
  @Nested(LineDto, { optional: true }) firstLine?: LineDto;
}

export class PackedDto {
  @KeyText() packId!: string;
}

/** An undo: idempotent, its repeat fenced by the step's key (the fenced-effect store it reaches). */
const undo = { timeout: seconds(5), effect: "idempotent" as const };

/** The card was declined. */
export class PaymentDeclinedError extends Error {}
/** A line could not be packed. */
export class PackingError extends Error {}

/**
 * What the real code of the shop's classes did, and the bugs a sabotage test turns on: a router
 * that throws on a boundary score, an undo that fails. Only a class the fuzzer runs for real
 * (`realComponents`) ever reaches them.
 */
export const shopReal = { routerRuns: 0, isRouterBroken: false };

export function resetShopReal(): void {
  shopReal.routerRuns = 0;
  shopReal.isRouterBroken = false;
}

const action = {
  timeout: seconds(5),
  effect: "at-least-once" as const,
  reason: "a test double: a repeat is harmless",
};

@Action({
  ...undo,
  name: "release-stock-action",
  description: "Releases the stock",
  input: { reservation: ReservationDto },
  deps: [FencedEffectRepository],
})
export class ReleaseStockAction {
  constructor(readonly fencedEffects: FencedEffectRepository) {}

  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  ...undo,
  name: "refund-charge-action",
  description: "Refunds the charge",
  input: { charge: ChargeDto },
  deps: [FencedEffectRepository],
})
export class RefundChargeAction {
  constructor(readonly fencedEffects: FencedEffectRepository) {}

  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  ...undo,
  name: "unpack-line-action",
  description: "Unpacks a line",
  input: { packed: PackedDto },
  deps: [FencedEffectRepository],
})
export class UnpackLineAction {
  constructor(readonly fencedEffects: FencedEffectRepository) {}

  /** The sabotage: the undo's real code always fails (the fuzzer must report it). */
  execute(): Promise<void> {
    return Promise.reject(new Error("the line cannot be unpacked"));
  }
}

@Action({
  ...action,
  name: "reserve-stock-action",
  description: "Reserves the stock",
  input: { small: SmallOrderDto },
  output: ReservationDto,
  compensateWith: ReleaseStockAction,
})
export class ReserveStockAction {
  execute(): Promise<ReservationDto> {
    return Promise.resolve({ reservationId: "r-1" });
  }
}

@Action({
  ...action,
  name: "charge-card-action",
  description: "Charges the card",
  input: { small: SmallOrderDto },
  output: ChargeDto,
  compensateWith: RefundChargeAction,
})
export class ChargeCardAction {
  execute(): Promise<ChargeDto> {
    return Promise.resolve({ chargeId: "c-1", score: 50 });
  }
}

@Action({
  ...action,
  name: "ship-parcel-action",
  description: "Ships",
  input: { charge: ChargeDto },
  output: ParcelDto,
})
export class ShipParcelAction {
  execute(): Promise<ParcelDto> {
    return Promise.resolve({ parcelId: "p-1" });
  }
}

@Action({
  ...action,
  name: "pack-line-action",
  description: "Packs one line",
  input: { line: LineDto },
  output: PackedDto,
  compensateWith: UnpackLineAction,
})
export class PackLineAction {
  execute(): Promise<PackedDto> {
    return Promise.resolve({ packId: "k-1" });
  }
}

@Action({
  ...action,
  name: "list-lines-action",
  description: "The order's lines",
  input: { large: LargeOrderDto },
  output: listOf(LineDto),
})
export class ListLinesAction {
  execute(input: { readonly large: LargeOrderDto }): Promise<readonly LineDto[]> {
    return Promise.resolve(input.large.lines);
  }
}

@Action({
  ...action,
  name: "seal-box-action",
  description: "Seals the box",
  input: { packed: listOf(PackedDto) },
})
export class SealBoxAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@WorkflowStart({ name: "shop-workflow-start", description: "An order", input: OrderDto })
export class ShopWorkflowStart {}

@WorkflowFinish({ name: "shipped-workflow-finish", description: "Shipped", output: ParcelDto })
export class ShippedWorkflowFinish {}

@WorkflowFinish({
  name: "held-workflow-finish",
  description: "Held for a person",
  output: ChargeDto,
})
export class HeldWorkflowFinish {}

@WorkflowFinish({ name: "rejected-workflow-finish", description: "Rejected", output: OrderDto })
export class RejectedWorkflowFinish {}

@WorkflowFinish({ name: "packed-workflow-finish", description: "Packed", output: LargeOrderDto })
export class PackedWorkflowFinish {}

@Agent({
  name: "triage-agent",
  description: "Tells a small order from a large one",
  prompt: inline("Classify the order."),
  model: "test/triage",
  input: { order: OrderDto },
  output: oneOf(SmallOrderDto, LargeOrderDto),
})
export class TriageAgent {}

/** Ships a well-scored charge, holds the rest — by code. */
@Router({
  name: "ship-gate-router",
  description: "Ships or holds",
  decidedBy: DecidedBy.Code,
  input: { charge: ChargeDto },
  routes: [ShipParcelAction, HeldWorkflowFinish],
})
export class ShipGateRouter {
  route(input: { readonly charge: ChargeDto }): unknown {
    shopReal.routerRuns += 1;
    if (shopReal.isRouterBroken && (input.charge.score === 0 || input.charge.score === 100))
      throw new RangeError("the gate cannot read a score at its edge");
    return input.charge.score >= 50 ? ShipParcelAction : HeldWorkflowFinish;
  }
}

export const shopPaths = [
  onStart(ShopWorkflowStart)
    .toAgent(TriageAgent)
    .toOneOf([
      toAction(ReserveStockAction)
        .toAction(ChargeCardAction)
        .onError(
          PaymentDeclinedError,
          toAction(ReleaseStockAction).toFinish(RejectedWorkflowFinish),
        )
        .toRouter(ShipGateRouter)
        .onRoute(toAction(ShipParcelAction).toFinish(ShippedWorkflowFinish))
        .onRoute(toFinish(HeldWorkflowFinish)),
      toAction(ListLinesAction)
        .forEachItem(toAction(PackLineAction), { maxItems: 3 })
        .join()
        .onError(LimitError.Items, toFinish(RejectedWorkflowFinish))
        .onError(PackingError, toFinish(RejectedWorkflowFinish))
        .toAction(SealBoxAction)
        .toFinish(PackedWorkflowFinish),
    ]),
] as const;

@Workflow({
  name: "shop-workflow",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  defaults: { actions: { timeout: seconds(5) }, models: { maxTokens: 1000 } },
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: shopPaths,
})
export class ShopWorkflow {}

@Application({
  name: "fuzz-shop-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [ShopWorkflow],
  budgets: TEST_BUDGETS,
})
export class FuzzShopApplication {}
