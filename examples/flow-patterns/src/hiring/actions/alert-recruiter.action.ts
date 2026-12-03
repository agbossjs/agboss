import { Action, type ActionHandler, type InputOf } from "@agboss/core";
import { RegisteredOfferDto } from "../dto/offer.dto.js";
import { RecruiterDeskService } from "../services/recruiter-desk.service.js";

/** An undo failed: a person takes the offer over. */
@Action({
  name: "alert-recruiter-action",
  description: "Tells the recruiter the offer could not be withdrawn",
  effect: "at-least-once",
  reason: "a duplicate alert is acceptable: the recruiter reads one more notice",
  input: { offer: RegisteredOfferDto },
  deps: [RecruiterDeskService],
})
export class AlertRecruiterAction implements ActionHandler<AlertRecruiterAction> {
  constructor(private readonly recruiterDeskService: RecruiterDeskService) {}

  async execute(input: InputOf<AlertRecruiterAction>): Promise<void> {
    const { offerId } = input.offer;
    await this.recruiterDeskService.alert(
      `Offer ${offerId} could not be withdrawn: withdraw it by hand`,
    );
  }
}
