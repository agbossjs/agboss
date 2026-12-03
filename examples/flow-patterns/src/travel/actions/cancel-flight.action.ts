import {
  Action,
  ExecutionContext,
  Idempotency,
  type ActionHandler,
  type InputOf,
} from "@agboss/core";
import { hours } from "@agboss/core/units";
import { TripFlightDto } from "../dto/trip.dto.js";
import { BookingDeskService } from "../services/booking-desk.service.js";

/**
 * The undo of `book-flight-action`; run automatically on a failed join, its step key is "<book-flight-action's key>:compensation". A rollback runs again after a takeover, so its write goes through `Idempotency.runOnce`:
 * once per business key, and the other system takes the step's idempotency key too.
 */
@Action({
  name: "cancel-flight-action",
  description: "Cancels the booked flight",
  effect: "idempotent",
  input: { flight: TripFlightDto },
  deps: [BookingDeskService, ExecutionContext, Idempotency],
})
export class CancelFlightAction implements ActionHandler<CancelFlightAction> {
  constructor(
    private readonly bookingDeskService: BookingDeskService,
    private readonly executionContext: ExecutionContext,
    private readonly idempotency: Idempotency,
  ) {}

  async execute(input: InputOf<CancelFlightAction>): Promise<void> {
    const idempotencyKey = this.executionContext.step.idempotencyKey;
    await this.idempotency.runOnce({
      name: "cancel-flight",
      key: `cancel-flight:${input.flight.bookingId}`,
      fingerprint: { bookingId: input.flight.bookingId },
      ttl: hours(48),
      execute: async () => {
        await this.bookingDeskService.cancelFlight(input.flight.bookingId, idempotencyKey);
        return { done: true };
      },
    });
  }
}
