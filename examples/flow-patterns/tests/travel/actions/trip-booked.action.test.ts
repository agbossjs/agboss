import { testUnit } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { TripBookedAction } from "../../../src/travel/actions/trip-booked.action.js";

describe("trip-booked-action", () => {
  it("gathers the two bookings' ids into the trip's answer", async () => {
    const { output } = await testUnit(TripBookedAction)({
      flight: { bookingId: "F-1" },
      hotel: { bookingId: "H-1" },
    });

    expect(output).toEqual({ flightBookingId: "F-1", hotelBookingId: "H-1" });
  });
});
