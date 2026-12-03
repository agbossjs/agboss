import {
  Action,
  ExecutionContext,
  Idempotency,
  type ActionHandler,
  type InputOf,
} from "@agboss/core";
import { hours } from "@agboss/core/units";
import { TripHotelDto } from "../dto/trip.dto.js";
import { BookingDeskService } from "../services/booking-desk.service.js";

/**
 * The undo of `book-hotel-action`. A rollback runs again after a takeover, so its write goes through `Idempotency.runOnce`:
 * once per business key, and the other system takes the step's idempotency key too.
 */
@Action({
  name: "cancel-hotel-action",
  description: "Cancels the booked hotel",
  effect: "idempotent",
  input: { hotel: TripHotelDto },
  deps: [BookingDeskService, ExecutionContext, Idempotency],
})
export class CancelHotelAction implements ActionHandler<CancelHotelAction> {
  constructor(
    private readonly bookingDeskService: BookingDeskService,
    private readonly executionContext: ExecutionContext,
    private readonly idempotency: Idempotency,
  ) {}

  async execute(input: InputOf<CancelHotelAction>): Promise<void> {
    const idempotencyKey = this.executionContext.step.idempotencyKey;
    await this.idempotency.runOnce({
      name: "cancel-hotel",
      key: `cancel-hotel:${input.hotel.bookingId}`,
      fingerprint: { bookingId: input.hotel.bookingId },
      ttl: hours(48),
      execute: async () => {
        await this.bookingDeskService.cancelHotel(input.hotel.bookingId, idempotencyKey);
        return { done: true };
      },
    });
  }
}
