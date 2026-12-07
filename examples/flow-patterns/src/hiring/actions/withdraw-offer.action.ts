import {
  Action,
  ExecutionContext,
  Idempotency,
  type ActionHandler,
  type InputOf,
} from "@agboss/core";
import { hours } from "@agboss/core/units";
import { RegisteredOfferDto } from "../dto/offer.dto.js";
import { AtsClientService } from "../services/ats-client.service.js";

/**
 * The undo of `register-offer-action`. A rollback runs again after a takeover, so its write goes through `Idempotency.runOnce`:
 * once per business key, and the other system takes the step's idempotency key too.
 */
@Action({
  name: "withdraw-offer-action",
  description: "Withdraws the offer registered in the ATS",
  effect: "idempotent",
  input: { offer: RegisteredOfferDto },
  deps: [AtsClientService, ExecutionContext, Idempotency],
})
export class WithdrawOfferAction implements ActionHandler<WithdrawOfferAction> {
  constructor(
    private readonly atsClientService: AtsClientService,
    private readonly executionContext: ExecutionContext,
    private readonly idempotency: Idempotency,
  ) {}

  async execute(input: InputOf<WithdrawOfferAction>): Promise<void> {
    const idempotencyKey = this.executionContext.step.idempotencyKey;
    await this.idempotency.runOnce({
      name: "withdraw-offer",
      key: `withdraw-offer:${input.offer.offerId}`,
      fingerprint: { offerId: input.offer.offerId },
      ttl: hours(48),
      execute: async () => {
        await this.atsClientService.withdrawOffer(input.offer.offerId, idempotencyKey);
        return { done: true };
      },
    });
  }
}
