import { Action, type ActionHandler, type InputOf, type OutputOf } from "@agboss/core";
import { OfferDraftDto } from "../dto/offer-draft.dto.js";
import { OfferSentDto } from "../dto/offer-sent.dto.js";
import { OfferMailer } from "../services/offer-mailer.service.js";

/** Sends the approved offer. */
@Action({
  name: "send-offer-action",
  description: "Sends the approved offer",
  effect: "at-least-once",
  reason: "a repeated offer mail is a duplicate the candidate can ignore",
  input: {
    draft: OfferDraftDto,
  },
  output: OfferSentDto,
  deps: [OfferMailer],
})
export class SendOfferAction implements ActionHandler<SendOfferAction> {
  constructor(private readonly mailer: OfferMailer) {}

  async execute(input: InputOf<SendOfferAction>): Promise<OutputOf<SendOfferAction>> {
    return { delivered: await this.mailer.send(input.draft.text) };
  }
}
