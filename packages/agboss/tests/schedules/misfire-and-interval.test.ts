/**
 * #1615 AC2: `every` slots are epoch-aligned, and the default grace of a missed slot. All instants are given, so there is
 * no clock to fake and nothing to wait for.
 */
import { describe, expect, it } from "vitest";
import { everySlots } from "../../src/schedules/interval-slots.js";
import { DEFAULT_MISFIRE_GRACE } from "../../src/schedules/schedule-policies.js";

describe("#1615 interval slots", () => {
  it("are the multiples of the interval since the epoch, strictly after the instant", () => {
    expect(everySlots(10_000).next(0)).toBe(10_000);
    expect(everySlots(10_000).next(9_999)).toBe(10_000);
    expect(everySlots(10_000).next(10_000)).toBe(20_000);
    expect(everySlots(10_000).next(1_766_500_000_123)).toBe(1_766_500_010_000);
    expect(everySlots(7 * 3_600_000).next(Date.parse("2026-12-23T00:00:00.000Z"))).toBe(
      Date.parse("2026-12-23T03:00:00.000Z"),
    );
  });
});

describe("#1615 misfire policy", () => {
  it("has a 15 minute default grace", () => {
    expect(DEFAULT_MISFIRE_GRACE).toBe(15 * 60_000);
  });
});
