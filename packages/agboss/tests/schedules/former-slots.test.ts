/**
 * Unit tests for `former-slots.ts` (#1615): `ownSlotsOf` and `slotsToLookAt` across boundary instants,
 * unparseable former cadences, `latestOfBoth` step bounds, `floorOf`, `firstOwnSlot`, and `told`.
 */
import { describe, expect, it } from "vitest";
import type { ScheduleRecord } from "../../src/infrastructure/schedule.repository.js";
import { CalendarProbes } from "../../src/schedules/calendar-probes.js";
import { ownSlotsOf, slotsToLookAt } from "../../src/schedules/former-slots.js";
import { everySlots } from "../../src/schedules/interval-slots.js";
import type { RawSlots } from "../../src/schedules/raw-slots.js";
import type { NextDueOptions } from "../../src/schedules/schedule-calendar.js";
import {
  ScheduleCalendarPolicy,
  ScheduleOverlapPolicy,
} from "../../src/schedules/schedule-policies.js";
import { asFixture } from "../helpers/as-fixture.js";

const MINUTE = 60_000;
const BASE = Date.parse("2026-01-05T09:00:00.000Z");
const at = (mins: number): number => BASE + mins * MINUTE;
const date = (mins: number): Date => new Date(at(mins));

const optionsWith = (slots: RawSlots, overrides: Partial<NextDueOptions> = {}): NextDueOptions => ({
  slots,
  policy: ScheduleCalendarPolicy.Skip,
  calendarSearchWindow: 60 * MINUTE,
  ...overrides,
});

const recordWith = (overrides: Partial<ScheduleRecord> = {}): ScheduleRecord =>
  asFixture<ScheduleRecord>({
    schedule: "unit-schedule",
    tenantId: "default",
    workflow: "digest-workflow",
    start: "tick-start",
    cadence: `every ${String(10 * MINUTE)} ms`,
    timeZone: "UTC",
    calendar: "none",
    overlapPolicy: ScheduleOverlapPolicy.Skip,
    isEnabled: true,
    ...overrides,
  });

/** A `RawSlots` backed by an explicit sorted list of instants, counting `within` calls. */
function listedSlots(instants: readonly number[]): RawSlots & { calls: number } {
  const sorted = [...instants].sort((a, b) => a - b);
  return {
    calls: 0,
    next: (after) => sorted.find((value) => value > after),
    within(after, upTo) {
      this.calls += 1;
      const inRange = sorted.filter((value) => value > after && value <= upTo);
      return { count: inRange.length, latest: inRange.at(-1) };
    },
  };
}

describe("ownSlotsOf", () => {
  const slots = everySlots(10 * MINUTE);

  it("returns the same options when cadenceSince is absent", () => {
    const options = optionsWith(slots);
    expect(ownSlotsOf(recordWith(), options)).toBe(options);
  });

  it("keeps a nextSlotAt at or before cadenceSince, and drops one strictly after it", () => {
    const base = optionsWith(slots);

    const equal = ownSlotsOf(
      recordWith({ cadenceSince: date(10), nextSlotAt: date(10) }),
      optionsWith(listedSlots([at(10), at(20)])),
    );
    const equalSpy = listedSlots([at(10), at(20)]);
    const equalSpied = ownSlotsOf(
      recordWith({ cadenceSince: date(10), nextSlotAt: date(10) }),
      optionsWith(equalSpy),
    );
    expect(equal.slots.next(at(9))).toBe(at(10));
    expect(equal.slots.next(at(10))).toBe(at(20));
    expect(equalSpied.slots.within(at(9), at(10))).toEqual({ count: 1, latest: at(10) });
    expect(equalSpied.slots.within(at(9), at(9))).toEqual({ count: 0, latest: undefined });
    expect(equalSpied.slots.within(at(10), at(10))).toEqual({ count: 0, latest: undefined });
    expect(equalSpy.calls).toBe(0);
    expect(equalSpied.slots.within(at(9), at(20))).toEqual({ count: 2, latest: at(20) });
    expect(equalSpy.calls).toBe(1);

    const before = ownSlotsOf(recordWith({ cadenceSince: date(10), nextSlotAt: date(5) }), base);
    expect(before.slots.next(at(0))).toBe(at(5));
    expect(before.slots.within(at(0), at(9))).toEqual({ count: 1, latest: at(5) });

    const after = ownSlotsOf(recordWith({ cadenceSince: date(10), nextSlotAt: date(15) }), base);
    expect(after.slots.next(at(0))).toBe(at(20));
    expect(after.slots.within(at(0), at(10))).toEqual({ count: 0, latest: undefined });

    const none = ownSlotsOf(recordWith({ cadenceSince: date(10) }), base);
    expect(none.slots.next(at(0))).toBe(at(20));
    expect(none.slots.within(at(0), at(10))).toEqual({ count: 0, latest: undefined });
  });
});

describe("slotsToLookAt — firstOwnSlot", () => {
  const slots = everySlots(10 * MINUTE);

  it("ignores rows without cadenceSince, without a named slot, not due, or already looked at", async () => {
    const declared = optionsWith(slots);

    expect(
      (
        await slotsToLookAt(
          recordWith({ nextFireAt: date(5), nextSlotAt: date(30) }),
          declared,
          at(10),
        )
      ).begins,
    ).toBeUndefined();

    expect(
      (
        await slotsToLookAt(
          recordWith({ cadenceSince: date(0), nextFireAt: date(5) }),
          declared,
          at(10),
        )
      ).begins,
    ).toBeUndefined();

    // named === cadenceSince is not past the change (must not call slots.next)
    let nextCallsAtEq = 0;
    const eqSpy: RawSlots = {
      next: (after) => {
        nextCallsAtEq += 1;
        return slots.next(after);
      },
      within: (a, b) => slots.within(a, b),
    };
    expect(
      (
        await slotsToLookAt(
          recordWith({ cadenceSince: date(10), nextSlotAt: date(10), nextFireAt: date(5) }),
          optionsWith(eqSpy),
          at(10),
        )
      ).begins,
    ).toBeUndefined();
    expect(nextCallsAtEq).toBe(0);

    // nextFireAt missing -> not due
    expect(
      (
        await slotsToLookAt(
          recordWith({ cadenceSince: date(0), nextSlotAt: date(30) }),
          declared,
          at(10),
        )
      ).begins,
    ).toBeUndefined();

    // nextFireAt in the future -> not due
    expect(
      (
        await slotsToLookAt(
          recordWith({ cadenceSince: date(0), nextSlotAt: date(30), nextFireAt: date(20) }),
          declared,
          at(10),
        )
      ).begins,
    ).toBeUndefined();

    // lastSlotAt > cadenceSince -> already looked at
    expect(
      (
        await slotsToLookAt(
          recordWith({
            cadenceSince: date(0),
            nextSlotAt: date(30),
            nextFireAt: date(5),
            lastSlotAt: date(10),
          }),
          declared,
          at(10),
        )
      ).begins,
    ).toBeUndefined();
  });

  it("finds an earlier own slot from nextSlotAt or search.slotAt when not yet looked at past cadenceSince", async () => {
    const declared = optionsWith(slots);

    // lastSlotAt === cadenceSince is NOT looked at yet
    const fromNext = await slotsToLookAt(
      recordWith({
        cadenceSince: date(0),
        nextSlotAt: date(30),
        nextFireAt: date(5),
        lastSlotAt: date(0),
      }),
      declared,
      at(10),
    );
    expect(fromNext.begins).toBe(at(10));

    // search.slotAt is used when nextSlotAt is absent
    const fromSearch = await slotsToLookAt(
      recordWith({
        cadenceSince: date(0),
        search: { slotAt: date(30), until: date(60) },
        nextFireAt: date(5),
      }),
      declared,
      at(10),
    );
    expect(fromSearch.begins).toBe(at(10));

    // raw >= row.named (both equal and greater) -> undefined without calling nextDueSlot
    let nextCallsGte = 0;
    const gteSpy: RawSlots = {
      next: (after) => {
        nextCallsGte += 1;
        return slots.next(after);
      },
      within: (a, b) => slots.within(a, b),
    };
    expect(
      (
        await slotsToLookAt(
          recordWith({ cadenceSince: date(0), nextSlotAt: date(10), nextFireAt: date(5) }),
          optionsWith(gteSpy),
          at(10),
        )
      ).begins,
    ).toBeUndefined();
    expect(nextCallsGte).toBe(1);

    // raw === undefined -> undefined without calling nextDueSlot
    let nextCallsEmpty = 0;
    const emptySpy: RawSlots = {
      next: () => {
        nextCallsEmpty += 1;
        return undefined;
      },
      within: () => ({ count: 0, latest: undefined }),
    };
    expect(
      (
        await slotsToLookAt(
          recordWith({ cadenceSince: date(0), nextSlotAt: date(30), nextFireAt: date(5) }),
          optionsWith(emptySpy),
          at(10),
        )
      ).begins,
    ).toBeUndefined();
    expect(nextCallsEmpty).toBe(1);

    // calendar closes all slots before row.named -> undefined
    const closesAll = new CalendarProbes({
      nextWorkingAt: () => Promise.resolve(Number.POSITIVE_INFINITY),
    });
    expect(
      (
        await slotsToLookAt(
          recordWith({ cadenceSince: date(0), nextSlotAt: date(30), nextFireAt: date(5) }),
          optionsWith(slots, { calendar: closesAll }),
          at(10),
        )
      ).begins,
    ).toBeUndefined();

    // calendar closes the first slot so the due slot equals row.named -> undefined
    const opensAt30 = new CalendarProbes({
      nextWorkingAt: (instant) => Promise.resolve(instant < at(30) ? at(30) : instant),
    });
    expect(
      (
        await slotsToLookAt(
          recordWith({ cadenceSince: date(0), nextSlotAt: date(30), nextFireAt: date(5) }),
          optionsWith(slots, { calendar: opensAt30 }),
          at(10),
        )
      ).begins,
    ).toBeUndefined();
  });
});

describe("slotsToLookAt — former slots", () => {
  it("treats passedSlotAt as closed when lastSlotAt is at or after it, and open when before or absent", async () => {
    const declared = optionsWith(everySlots(10 * MINUTE));

    expect(
      (
        await slotsToLookAt(
          recordWith({ passedSlotAt: date(10), lastSlotAt: date(10) }),
          declared,
          at(20),
        )
      ).former,
    ).toBeUndefined();

    expect(
      (
        await slotsToLookAt(
          recordWith({ passedSlotAt: date(10), lastSlotAt: date(15) }),
          declared,
          at(20),
        )
      ).former,
    ).toBeUndefined();

    const openWithEarlierLast = await slotsToLookAt(
      recordWith({ passedSlotAt: date(10), lastSlotAt: date(5) }),
      declared,
      at(20),
    );
    expect(openWithEarlierLast.former).toBeDefined();
    expect(openWithEarlierLast.former?.kept).toBe(at(10));
    expect(openWithEarlierLast.former?.told(at(9))).toBe(0);
    expect(openWithEarlierLast.former?.told(at(10))).toBe(0);
    expect(openWithEarlierLast.former?.uncounted).toBeUndefined();
  });

  it("finds kept slot for a parseable former cadence with since", async () => {
    const declared = optionsWith(everySlots(10 * MINUTE));

    // parseable former cadence with since: includes first even if before since
    const withSince = await slotsToLookAt(
      recordWith({
        cadenceSince: date(25),
        nextSlotAt: date(40),
        passedSlotAt: date(5),
        passedRest: {
          until: date(30),
          since: date(15),
          cadence: `every ${String(5 * MINUTE)} ms`,
        },
      }),
      declared,
      at(50),
    );
    expect(withSince.former?.kept).toBe(at(30));
    expect(withSince.former?.last).toBe(at(30));
    // 5 (kept from before since), 20, 25, 30 -> 3 slots up to 25; 4 minus kept (30) = 3 up to 30
    expect(withSince.former?.told(at(25))).toBe(3);
    expect(withSince.former?.told(at(30))).toBe(3);
    expect(withSince.former?.options.slots.next(at(30))).toBe(at(40));
  });

  it("handles an unparseable former cadence via withinOne and uncounted", async () => {
    const declared = optionsWith(everySlots(10 * MINUTE));
    const bad = await slotsToLookAt(
      recordWith({
        passedSlotAt: date(10),
        passedRest: { until: date(30), since: date(5), cadence: "not a cadence" },
      }),
      declared,
      at(50),
    );
    expect(bad.former?.uncounted).toEqual({
      from: date(10),
      until: date(30),
      cadence: "not a cadence",
    });
    expect(bad.former?.kept).toBe(at(10));
    expect(bad.former?.last).toBe(at(10));
    expect(bad.former?.told(at(5))).toBe(0);
    expect(bad.former?.told(at(10))).toBe(0);
  });

  it("sets floorOf accurately from cadenceSince, nextSlotAt, and until", async () => {
    const declared = optionsWith(everySlots(10 * MINUTE));

    // cadenceSince absent, nextSlotAt absent -> floor falls back to until (last)
    const noSince = await slotsToLookAt(
      recordWith({
        passedSlotAt: date(5),
        passedRest: {
          until: date(20),
          cadence: `every ${String(5 * MINUTE)} ms`,
        },
      }),
      declared,
      at(50),
    );
    expect(noSince.former?.kept).toBe(at(20));
    expect(noSince.former?.options.slots.next(at(20))).toBe(at(30));

    // nextSlotAt === cadenceSince -> floor is since (not next - 1)
    const eqSince = await slotsToLookAt(
      recordWith({
        cadenceSince: date(20),
        nextSlotAt: date(20),
        passedSlotAt: date(5),
        passedRest: {
          until: date(10),
          cadence: `every ${String(5 * MINUTE)} ms`,
        },
      }),
      declared,
      at(50),
    );
    expect(eqSince.former?.options.slots.next(at(15))).toBe(at(30));

    // nextSlotAt > cadenceSince -> floor is next - 1 so next itself is included
    const afterSince = await slotsToLookAt(
      recordWith({
        cadenceSince: date(10),
        nextSlotAt: date(30),
        passedSlotAt: date(5),
        passedRest: {
          until: date(10),
          cadence: `every ${String(5 * MINUTE)} ms`,
        },
      }),
      declared,
      at(50),
    );
    expect(afterSince.former?.options.slots.next(at(15))).toBe(at(30));
  });

  it("stops latestOfBoth after MAX_STEPS (1000) and when either cadence runs out", async () => {
    // Disjoint even/odd minute slots: never match within 1000 steps
    const odds = Array.from({ length: 1_500 }, (_, i) => at(i * 2 + 1));
    const result = await slotsToLookAt(
      recordWith({
        passedSlotAt: date(0),
        passedRest: { until: date(2_500), cadence: `every ${String(2 * MINUTE)} ms` },
      }),
      optionsWith(listedSlots(odds)),
      at(3_000),
    );
    expect(result.former?.kept).toBeUndefined();
    expect(result.former?.told(at(2_500))).toBe(1_251);

    // Count exact iterations: 1000 calls inside latestOfBoth
    const oddSlots = listedSlots(odds);
    const counted = await slotsToLookAt(
      recordWith({
        passedSlotAt: date(0),
        passedRest: { until: date(2_500), cadence: `every ${String(2 * MINUTE)} ms` },
      }),
      optionsWith(oddSlots),
      at(3_000),
    );
    expect(counted.former?.kept).toBeUndefined();
    expect(oddSlots.calls).toBe(1_000);

    // Second cadence has no slots in [first, until] -> other === undefined (stops after 1 call, never passes NaN)
    const noOtherSpy = listedSlots([at(100)]);
    const noOther = await slotsToLookAt(
      recordWith({
        passedSlotAt: date(10),
        passedRest: { until: date(20), cadence: `every ${String(5 * MINUTE)} ms` },
      }),
      optionsWith(noOtherSpy),
      at(200),
    );
    expect(noOther.former?.kept).toBeUndefined();
    expect(noOtherSpy.calls).toBe(1);

    // First cadence has no slot in [first, until] while second does -> one === undefined, other !== undefined (stops after 1 call, never passes NaN)
    const noOneSpy = listedSlots([at(15)]);
    const noOne = await slotsToLookAt(
      recordWith({
        passedSlotAt: date(11),
        passedRest: { until: date(19), cadence: `every ${String(10 * MINUTE)} ms` },
      }),
      optionsWith(noOneSpy),
      at(200),
    );
    expect(noOne.former?.kept).toBeUndefined();
    expect(noOneSpy.calls).toBe(1);
  });

  it("returns zero count and undefined latest when a single former slot falls outside (after, upTo]", async () => {
    const declared = optionsWith(everySlots(10 * MINUTE));
    const single = await slotsToLookAt(
      recordWith({
        passedSlotAt: date(10),
        passedRest: { until: date(30), cadence: "not a cadence" },
      }),
      declared,
      at(50),
    );
    expect(single.former?.options.slots.within(at(0), at(10))).toEqual({
      count: 1,
      latest: at(10),
    });
    expect(single.former?.options.slots.within(at(10), at(15))).toEqual({
      count: 0,
      latest: undefined,
    });
    expect(single.former?.options.slots.within(at(0), at(9))).toEqual({
      count: 0,
      latest: undefined,
    });
  });
});
