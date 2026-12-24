import { expect } from "vitest";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import { ScheduleOverlapPolicy } from "../../schedules/schedule-policies.js";
import type { ContractCase } from "./define.js";
import {
  APPLICATION,
  at,
  claimedNow,
  clockTo,
  declared,
  definitionOf,
  dueAt,
  FIRE,
  goingOn,
  MINUTELY,
  recordIn,
  RESERVED,
  reservedIn,
  SKIPPED,
} from "./schedule-data.js";

const HOURLY = { cadence: "every 3600000 ms" };
const BUFFERING = { overlapPolicy: ScheduleOverlapPolicy.BufferOne };
const DORMANT = { nextFireAt: undefined, nextSlotAt: undefined };

/** The slots skipped before a reserved one (#1615): counted once, by the look that skipped them, whoever tells them. */
const SKIPPED_CASES: readonly ContractCase<ScheduleRepository>[] = [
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
    name: "slots nobody can count are kept on the reservation as the counted ones are, through a declaration and a second try",
    run: async ({ clock, first, second }) => {
      const uncounted = { from: at(-9), until: at(-2), cadence: "every new moon" };
      await declared(first);
      const { claim } = await claimedNow(first);
      await first.reserveFire(claim, { ...FIRE, uncounted });
      expect((await recordIn(second)).reserved?.uncounted).toEqual(uncounted);
      await declared(second, { ...HOURLY, ...dueAt(60) });

      await clockTo(clock, 5);
      const again = await claimedNow(second);
      await second.reserveFire(again.claim, FIRE);

      expect((await recordIn(first)).reserved?.uncounted).toEqual(uncounted);
    },
  },
  {
    name: "a reservation moves the schedule on: the slots that come after it are kept, or answered, by the next declaration",
    run: async ({ clock, first, second }) => {
      const ways = [
        [definitionOf({ ...HOURLY, ...dueAt(60) })],
        [],
        [definitionOf({ tenantId: "t-2", ...dueAt(60) })],
      ];
      for (const [no, way] of ways.entries()) {
        const slot = no * 10;
        await clockTo(clock, slot);
        await declared(first, dueAt(slot));
        const fire = { slotAt: at(slot), executionId: `e-${String(no)}` };
        const { claim } = await claimedNow(first);
        await first.reserveFire(claim, { ...fire, next: dueAt(slot + 1) });
        expect(await recordIn(second)).toMatchObject(dueAt(slot + 1));
        await clockTo(clock, slot + 4);

        const { dropped } = await second.declare(APPLICATION, way);

        const rest = { until: at(slot + 4), cadence: MINUTELY };
        const record = await recordIn(first);
        if (no === 0) {
          expect(dropped).toEqual([]);
          expect(record).toMatchObject({ passedSlotAt: at(1), passedRest: rest, reserved: fire });
        } else expect(dropped).toMatchObject([{ slotAt: at(slot + 1), rest }]);
        const settling = await claimedNow(second);
        await second.commitEvaluation(settling.claim, { ...goingOn(0), ...DORMANT, givenUp: fire });
      }
    },
  },
  {
    name: "a reservation without a next leaves the schedule where it was, and one made again does not move it",
    run: async ({ clock, first, second }) => {
      await declared(first, dueAt(0));
      const { claim } = await claimedNow(first);
      await first.reserveFire(claim, FIRE);
      expect(await recordIn(first)).toMatchObject(dueAt(0));
      const search = { slotAt: at(2), until: at(90) };
      await clockTo(clock, 2);
      const settling = await claimedNow(second);
      await second.commitEvaluation(settling.claim, goingOn(2, { givenUp: FIRE }));

      const next = { nextFireAt: at(2), nextSlotAt: undefined, search };
      const fire = { slotAt: at(2), executionId: "e-2" };
      const look = await claimedNow(second);
      await second.reserveFire(look.claim, { ...fire, next });
      await second.reserveFire(look.claim, { ...fire, next: dueAt(8) });

      const record = await recordIn(first);
      expect(record).toMatchObject({ nextFireAt: at(2), search });
      expect(record.nextSlotAt).toBeUndefined();
    },
  },
];

export const scheduleSkippedCases = (): readonly ContractCase<ScheduleRepository>[] =>
  SKIPPED_CASES;
