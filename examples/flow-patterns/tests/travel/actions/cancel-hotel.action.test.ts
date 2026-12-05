import { Injectable } from "@agboss/core";
import { testUnit } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { CancelHotelAction } from "../../../src/travel/actions/cancel-hotel.action.js";
import { BookingDeskService } from "../../../src/travel/services/booking-desk.service.js";

const cancelled: string[] = [];

@Injectable()
class FakeBookingDeskService extends BookingDeskService {
  override cancelHotel(bookingId: string): Promise<void> {
    cancelled.push(bookingId);
    return Promise.resolve();
  }
}

describe("cancel-hotel-action", () => {
  it("cancels the hotel once per booking, however often the rollback runs", async () => {
    const cancel = testUnit(CancelHotelAction, { services: [FakeBookingDeskService] });

    await cancel({ hotel: { bookingId: "H-1" } });
    await cancel({ hotel: { bookingId: "H-1" } });

    expect(cancelled).toEqual(["H-1"]);
  });
});
