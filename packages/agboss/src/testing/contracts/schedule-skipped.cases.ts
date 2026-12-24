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
];

export const scheduleSkippedCases = (): readonly ContractCase<ScheduleRepository>[] =>
  SKIPPED_CASES;
