import {
  Action,
  ExecutionContext,
  Idempotency,
  type ActionHandler,
  type InputOf,
} from "@agboss/core";
import { hours } from "@agboss/core/units";
import { OnboardingSlotDto } from "../dto/offer.dto.js";
import { HrCalendarService } from "../services/hr-calendar.service.js";

/**
 * The undo of `book-onboarding-slot-action`. A rollback runs again after a takeover, so its write goes through `Idempotency.runOnce`:
 * once per business key, and the other system takes the step's idempotency key too.
 */
@Action({
  name: "release-onboarding-slot-action",
  description: "Releases the onboarding slot booked in the HR calendar",
  effect: "idempotent",
  input: { slot: OnboardingSlotDto },
  deps: [HrCalendarService, ExecutionContext, Idempotency],
})
export class ReleaseOnboardingSlotAction implements ActionHandler<ReleaseOnboardingSlotAction> {
  constructor(
    private readonly hrCalendarService: HrCalendarService,
    private readonly executionContext: ExecutionContext,
    private readonly idempotency: Idempotency,
  ) {}

  async execute(input: InputOf<ReleaseOnboardingSlotAction>): Promise<void> {
    const idempotencyKey = this.executionContext.step.idempotencyKey;
    await this.idempotency.runOnce({
      name: "release-onboarding-slot",
      key: `release-slot:${input.slot.slotId}`,
      fingerprint: { slotId: input.slot.slotId },
      ttl: hours(48),
      execute: async () => {
        await this.hrCalendarService.releaseSlot(input.slot.slotId, idempotencyKey);
        return { done: true };
      },
    });
  }
}
