import {
  Action,
  ExecutionContext,
  type ActionHandler,
  type InputOf,
  type OutputOf,
} from "@agboss/core";
import { OfferConfirmedDto, OfferLetterSentDto, RegisteredOfferDto } from "../dto/offer.dto.js";
import { AtsClientService } from "../services/ats-client.service.js";

/** The commit point: once it succeeds, nothing undoes the offer or the slot any more. */
@Action({
  name: "confirm-offer-action",
  description: "Confirms the offer in the ATS once the letter is sent",
  effect: "at-least-once",
  reason: "the ATS confirms by the step's idempotency key, so a repeat confirms the offer once",
  input: { offer: RegisteredOfferDto, sent: OfferLetterSentDto },
  output: OfferConfirmedDto,
  deps: [AtsClientService, ExecutionContext],
})
export class ConfirmOfferAction implements ActionHandler<ConfirmOfferAction> {
  constructor(
    private readonly atsClientService: AtsClientService,
    private readonly executionContext: ExecutionContext,
  ) {}

  async execute(input: InputOf<ConfirmOfferAction>): Promise<OutputOf<ConfirmOfferAction>> {
    const { offerId } = input.offer;
    await this.atsClientService.confirmOffer(offerId, this.executionContext.step.idempotencyKey);
    return { offerId };
  }
}
