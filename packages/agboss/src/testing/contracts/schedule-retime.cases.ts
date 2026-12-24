import { expect } from "vitest";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import { ScheduleOverlapPolicy } from "../../schedules/schedule-policies.js";
import type { ContractCase } from "./define.js";
import {
  APPLICATION,
  at,
  claimedNames,
  claimedNow,
  clockTo,
  declared,
  definitionOf,
  dueAt,
  evaluated,
  FIRE,
  goingOn,
  KEY,
  NEW_BUILD,
  recordIn,
  RESERVED,
  reservedIn,
  SKIPPED,
} from "./schedule-data.js";

const HOURLY = { cadence: "every 3600000 ms" };
const SEARCH = { slotAt: at(20), until: at(500) };
/** A search the calendar has not answered yet: it goes on at once. */
const SEARCHING = { nextFireAt: at(0), nextSlotAt: undefined, search: SEARCH };
const DORMANT = { nextFireAt: undefined, nextSlotAt: undefined };
const BUFFERING = { overlapPolicy: ScheduleOverlapPolicy.BufferOne };

const droppedOf = (slot: number, more: object = {}) => ({
  ...{ schedule: KEY.schedule, tenantId: "t-1", slotAt: at(slot) },
  ...more,
});

/** Where a schedule goes on after a declaration (#1615): no slot that had come disappears, and none is looked at twice. */
const RETIME_CASES: readonly ContractCase<ScheduleRepository>[] = [
  {
    name: "a new cadence, zone or calendar, or a schedule enabled again, takes the declaration's next slot",
    run: async ({ first }) => {
      const words = [
        HOURLY,
        { ...HOURLY, timeZone: "Europe/Berlin" },
        { ...HOURLY, timeZone: "Europe/Berlin", calendar: "opening-hours Skip 366 d" },
      ];
      await declared(first, dueAt(5));
      for (const [no, word] of words.entries()) {
        await declared(first, { ...word, ...dueAt(10 + no) });
        expect(await recordIn(first)).toMatchObject(dueAt(10 + no));
      }

      await declared(first, { ...words[2], isEnabled: false, ...dueAt(30) });
      expect((await recordIn(first)).nextFireAt).toBeUndefined();
      await declared(first, { ...words[2], ...dueAt(40) });
      expect(await recordIn(first)).toMatchObject(dueAt(40));
    },
  },
  {
    name: "an earlier slot of the same cadence is taken — a calendar that opens earlier —, one looked at already is not",
    run: async ({ clock, first }) => {
      await declared(first, dueAt(9));
      await declared(first, dueAt(3));
      expect(await recordIn(first)).toMatchObject(dueAt(3));

      await clockTo(clock, 3);
      const { claim } = await claimedNow(first);
      await first.commitEvaluation(claim, goingOn(9, { lastSlotAt: at(3) }));
      await declared(first, dueAt(3));
      expect(await recordIn(first)).toMatchObject(dueAt(9));
      await declared(first, DORMANT);
      expect(await recordIn(first)).toMatchObject(dueAt(9));

      await clockTo(clock, 9);
      const last = await claimedNow(first);
      await first.commitEvaluation(last.claim, { ...goingOn(9), ...DORMANT });
      expect((await recordIn(first)).nextFireAt).toBeUndefined();
      await declared(first, dueAt(12));
      expect(await recordIn(first)).toMatchObject(dueAt(12));
    },
  },
  {
    name: "a slot that had come when the cadence changed is kept for the next evaluation, and is due at once",
    run: async ({ clock, first, second }) => {
      await declared(first);
      await clockTo(clock, 2);

      const { dropped } = await second.declare(APPLICATION, [
        definitionOf({ ...HOURLY, ...dueAt(60) }),
      ]);

      expect(dropped).toEqual([]);
      expect(await first.countDue(APPLICATION)).toBe(1);
      const { claim, record } = await claimedNow(first);
      expect(record).toMatchObject({ passedSlotAt: at(0), ...dueAt(60) });
      // settled something else first: it stays
      await first.commitEvaluation(claim, goingOn(60, { passedSlotAt: at(0) }));
      const again = await claimedNow(first);
      expect(again.record.passedSlotAt).toEqual(at(0));
      await first.commitEvaluation(again.claim, goingOn(60, { lastSlotAt: at(0) }));
      expect((await recordIn(first)).passedSlotAt).toBeUndefined();
      expect(await claimedNames(first)).toEqual([]);
    },
  },
  {
    name: "a second change before anyone looked keeps the later slot, and answers the older one as dropped",
    run: async ({ clock, first }) => {
      await declared(first);
      await clockTo(clock, 2);
      await declared(first, { ...HOURLY, ...dueAt(3) });
      await clockTo(clock, 4);

      const { dropped } = await first.declare(APPLICATION, [definitionOf(dueAt(5))]);

      expect(dropped).toEqual([droppedOf(0)]);
      expect(await recordIn(first)).toMatchObject({
        ...{ passedSlotAt: at(3), droppedSlotAt: at(0) },
        ...dueAt(5),
      });
    },
  },
  {
    name: "a slot that had come, and one that was buffered, are answered as dropped when the schedule stops or moves",
    run: async ({ clock, first }) => {
      const ways = [
        [],
        [definitionOf({ ...BUFFERING, isEnabled: false })],
        [definitionOf({ ...BUFFERING, tenantId: "t-2", ...dueAt(60) })],
      ];
      for (const [no, way] of ways.entries()) {
        const slot = no * 10;
        await clockTo(clock, slot);
        await declared(first, { ...BUFFERING, ...dueAt(slot) });
        const { claim } = await claimedNow(first);
        await first.commitEvaluation(claim, goingOn(slot + 1, { bufferedSlotAt: at(slot) }));
        await clockTo(clock, slot + 2);

        const { dropped } = await first.declare(APPLICATION, way);

        expect([...dropped].sort((a, b) => a.slotAt.getTime() - b.slotAt.getTime())).toEqual([
          droppedOf(slot),
          droppedOf(slot + 1),
        ]);
        const record = await recordIn(first);
        expect(record.droppedSlotAt).toEqual(at(slot + 1));
        expect([record.bufferedSlotAt, record.passedSlotAt]).toEqual([undefined, undefined]);
        expect(await claimedNames(first)).toEqual([]);
      }
    },
  },
  {
    name: "a slot still to come is dropped without a word: nothing was missed",
    run: async ({ first }) => {
      await declared(first, dueAt(1));

      expect((await first.declare(APPLICATION, [])).dropped).toEqual([]);
      expect((await recordIn(first)).droppedSlotAt).toBeUndefined();
    },
  },
  {
    name: "only BufferOne keeps a buffered slot: another policy drops it, and says so",
    run: async ({ first }) => {
      await evaluated(first, goingOn(1, { bufferedSlotAt: at(0) }), BUFFERING);

      const { dropped } = await first.declare(APPLICATION, [definitionOf(dueAt(1))]);

      expect(dropped).toEqual([droppedOf(0)]);
      expect((await recordIn(first)).bufferedSlotAt).toBeUndefined();
    },
  },
  {
    name: "a slot that is reserved is not said to be dropped: its reservation says what became of it",
    run: async ({ clock, first }) => {
      await reservedIn(first);
      await clockTo(clock, 2);

      expect((await first.declare(APPLICATION, [])).dropped).toEqual([]);
      expect((await recordIn(first)).reserved).toEqual(RESERVED);
    },
  },
  {
    name: "the slots a reservation passed over are counted on it, through every declaration, and answered as dropped by none",
    run: async ({ clock, first, second }) => {
      const ways = [
        [definitionOf({ ...BUFFERING, ...HOURLY, ...dueAt(60) })],
        [definitionOf({ ...HOURLY, ...dueAt(60) })],
        [],
        [definitionOf({ ...BUFFERING, tenantId: "t-2", ...dueAt(60) })],
      ];
      for (const [no, way] of ways.entries()) {
        const slot = no * 10;
        await clockTo(clock, slot);
        await declared(first, { ...BUFFERING, ...dueAt(slot) });
        const { claim } = await claimedNow(first);
        await first.commitEvaluation(claim, goingOn(slot + 1, { bufferedSlotAt: at(slot) }));
        await clockTo(clock, slot + 4);
        const fire = { slotAt: at(slot + 4), executionId: `e-${String(no)}` };
        const look = await claimedNow(first);
        await first.reserveFire(look.claim, { ...fire, skipped: SKIPPED });

        const { dropped } = await second.declare(APPLICATION, way);

        expect(dropped).toEqual([]);
        const settling = await claimedNow(second);
        expect(settling.record.reserved).toMatchObject({ ...fire, skipped: SKIPPED });
        await second.commitEvaluation(settling.claim, { ...goingOn(0), ...DORMANT, givenUp: fire });
        expect((await recordIn(first)).reserved).toBeUndefined();
      }
    },
  },
  {
    name: "a reservation says what its first look skipped: reserved again it keeps that, and without a word it skipped none",
    run: async ({ clock, first, second }) => {
      await reservedIn(first);
      await clockTo(clock, 5);
      const { claim } = await claimedNow(second);
      await second.reserveFire(claim, { ...FIRE, skipped: { misfire: 7 } });
      expect((await recordIn(first)).reserved).toEqual(RESERVED);

      await second.commitEvaluation(claim, goingOn(0, { givenUp: FIRE }));
      const next = await claimedNow(second);
      await second.reserveFire(next.claim, { slotAt: at(1), executionId: "e-2" });
      expect((await recordIn(first)).reserved?.skipped).toEqual({});
    },
  },
  {
    name: "how far a search came stays through a claim that ran out and a new build, and goes with a new cadence or calendar",
    run: async ({ clock, first, second }) => {
      await evaluated(first, { ...goingOn(0), ...SEARCHING });
      await claimedNow(first);
      await clockTo(clock, 1);
      expect((await claimedNow(second)).record.search).toEqual(SEARCH);

      const anew = { ...SEARCHING, search: { slotAt: at(3), until: at(9) } };
      await first.declare(APPLICATION, [definitionOf(anew)], NEW_BUILD);
      expect((await recordIn(second)).search).toEqual(SEARCH);

      for (const words of [HOURLY, { ...HOURLY, calendar: "opening-hours Skip 366 d" }]) {
        const search = { slotAt: at(words === HOURLY ? 4 : 5), until: at(9) };
        const definition = definitionOf({ ...words, ...anew, search });
        await first.declare(APPLICATION, [definition], NEW_BUILD);
        expect((await recordIn(second)).search).toEqual(search);
      }
    },
  },
  {
    name: "a slot found before the place a search came to is taken: the calendar opens earlier now",
    run: async ({ first }) => {
      await evaluated(first, { ...goingOn(0), ...SEARCHING });

      await declared(first, dueAt(30));
      expect((await recordIn(first)).search).toEqual(SEARCH);
      await declared(first, dueAt(10));

      expect(await recordIn(first)).toMatchObject(dueAt(10));
      expect((await recordIn(first)).search).toBeUndefined();
    },
  },
];

export const scheduleRetimeCases = (): readonly ContractCase<ScheduleRepository>[] => RETIME_CASES;
