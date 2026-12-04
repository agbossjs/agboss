import { testUnit } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { OffsiteBookingAction } from "../../../src/approvals/actions/offsite-booking.action.js";

describe("offsite-booking-action", () => {
  it("puts each buyer's answer into one line, booked or declined", async () => {
    const { output } = await testUnit(OffsiteBookingAction)({
      venue: { venue: "Alps lodge", isBooked: true },
      flights: { route: "TLV-ZRH", isBooked: false },
    });

    expect(output.summary).toBe("venue Alps lodge: booked; flights TLV-ZRH: declined");
  });
});
