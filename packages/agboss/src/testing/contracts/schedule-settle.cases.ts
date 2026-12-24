import { expect } from "vitest";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import { definedOf } from "../../infrastructure/clock.js";
import type { ContractCase } from "./define.js";
import {
  APPLICATION,
  at,
  claimOf,
  claimedNames,
  claimedNow,
  clockTo,
  declared,
  definitionOf,
  dueAt,
  FIRE,
  goingOn,
  KEY,
  LATER_FIRE,
  OTHER_APPLICATION,
  recordIn,
  RESERVED,
  reservedIn,
} from "./schedule-data.js";

const FIRED = { ...FIRE, firedAt: at(0) };
const OTHER = { tenantId: "t-2", ...dueAt(60) };
/** What a settled reservation leaves of a schedule that has no next slot. */
const OVER = { ...goingOn(0), nextFireAt: undefined, nextSlotAt: undefined };

/** The ways a schedule stops between a reservation and its commit, by a declaration. */
const STOPS = [
  ["no longer declared", []],
  ["disabled", [definitionOf({ isEnabled: false })]],
] as const;

/** A fire that was reserved when its schedule changed (#1615): it is settled, whatever became of the schedule. */
const SETTLE_CASES: readonly ContractCase<ScheduleRepository>[] = [
  ...STOPS.map(([how, definitions]): ContractCase<ScheduleRepository> => ({
    name: `the reservation of a schedule that is ${how} is claimed once more, to be settled and for nothing else`,
    run: async ({ clock, first, second }) => {
      await reservedIn(first);
      await first.declare(APPLICATION, definitions);
      expect(await second.countDue(APPLICATION)).toBe(1);

      const { claim, record } = await claimedNow(second);
      expect(record).toMatchObject({ isEnabled: false, reserved: RESERVED });
      expect(await second.reserveFire(claim, FIRE)).toEqual({ kind: "stopped" });
      expect(await second.commitEvaluation(claim, { ...OVER, fired: FIRED })).toBe("committed");

      await clockTo(clock, 9);
      expect(await claimedNames(first)).toEqual([]);
      expect(await first.countDue(APPLICATION)).toBe(0);
      expect(await first.deleteFiresBefore(APPLICATION, at(1))).toBe(1);
    },
  })),
  {
    name: "a redeclaration keeps the reservation, a new cadence too",
    run: async ({ first, second }) => {
      await reservedIn(first);

      await declared(second, { cadence: "every 600000 ms", ...dueAt(90) });

      expect((await claimedNow(second)).record.reserved).toEqual(RESERVED);
    },
  },
  {
    name: "a schedule that moved settles what it reserved for the first tenant, in that tenant's name",
    run: async ({ first, second }) => {
      await reservedIn(first);
      await declared(second, OTHER);

      const { claim, record } = await claimedNow(second);
      expect(record).toMatchObject({ tenantId: "t-2", reserved: RESERVED });
      await second.commitEvaluation(claim, goingOn(0, { fired: FIRED }));

      // the second tenant's schedule does not fire the slot again, and is not told whose execution did
      const next = await claimedNow(second);
      expect(await second.reserveFire(next.claim, { ...FIRE, executionId: "e-2" })).toEqual({
        kind: "already-fired",
        executionId: undefined,
      });
      // the ledger's row is the first tenant's
      await second.commitEvaluation(next.claim, goingOn(0));
      await declared(second);
      const back = await claimedNow(second);
      expect(await second.reserveFire(back.claim, { ...FIRE, executionId: "e-3" })).toEqual({
        kind: "already-fired",
        executionId: "e-1",
      });
    },
  },
  {
    name: "a paused schedule's reservation is claimed; held, it is left alone until the pause is lifted",
    run: async ({ clock, first, second }) => {
      await reservedIn(first);
      await first.pause(KEY);

      const { claim, record } = await claimedNow(second);
      expect(record).toMatchObject({ isPaused: true, reserved: RESERVED });
      expect(await second.holdReservation(claim)).toBe("held");

      expect(await second.holdReservation(claim)).toBe("claim-lost");
      expect((await recordIn(first)).reserved).toEqual({ ...RESERVED, isHeld: true });
      await clockTo(clock, 9);
      expect(await claimedNames(first)).toEqual([]);
      expect(await first.countDue(APPLICATION)).toBe(0);

      await first.resume(KEY, { catchesUp: false });
      expect((await claimedNow(first)).record.reserved).toEqual(RESERVED);
    },
  },
  {
    name: "the reserved roots are those of every application, held and moved ones too, each under the tenant it was reserved for",
    run: async ({ first, second }) => {
      expect(await first.findReservedRoots()).toEqual([]);
      await reservedIn(first);
      await first.declare(OTHER_APPLICATION, [definitionOf({ tenantId: "t-3" })]);
      const [other] = await first.claimDue(OTHER_APPLICATION, claimOf());
      await first.reserveFire(definedOf(other, "it is due").claim, LATER_FIRE);
      const both = [
        { tenantId: "t-1", executionId: "e-1" },
        { tenantId: "t-3", executionId: "e-2" },
      ];
      const reserved = async () =>
        [...(await second.findReservedRoots())].sort((a, b) =>
          a.executionId.localeCompare(b.executionId),
        );
      expect(await reserved()).toEqual(both);

      await first.pause(KEY);
      await first.holdReservation((await claimedNow(first)).claim);
      expect(await reserved()).toEqual(both);
      await declared(first, OTHER);
      expect(await reserved()).toEqual(both);

      await first.commitEvaluation((await claimedNow(first)).claim, { ...OVER, fired: FIRED });
      expect(await reserved()).toEqual(both.slice(1));
    },
  },
  {
    name: "a held reservation is claimed again when its schedule stops or moves: nobody waits for the pause any more",
    run: async ({ first }) => {
      for (const definitions of [[], [definitionOf(OTHER)]]) {
        await reservedIn(first);
        await first.pause(KEY);
        await first.holdReservation((await claimedNow(first)).claim);

        await first.declare(APPLICATION, definitions);

        const { claim, record } = await claimedNow(first);
        expect(record).toMatchObject({ isPaused: true, reserved: RESERVED });
        await first.commitEvaluation(claim, { ...OVER, givenUp: FIRE });
        await first.resume(KEY, { catchesUp: false });
      }
    },
  },
  {
    name: "only a paused schedule holds a reservation, and only one it has",
    run: async ({ first }) => {
      const claim = await reservedIn(first);
      expect(await first.holdReservation(claim)).toBe("nothing-to-hold");
      expect((await recordIn(first)).reserved).toEqual(RESERVED);
      expect(await first.commitEvaluation(claim, goingOn(0, { fired: FIRED }))).toBe("committed");

      const next = await claimedNow(first);
      expect(await first.holdReservation(next.claim)).toBe("nothing-to-hold");
      expect(await first.reserveFire(next.claim, LATER_FIRE)).toEqual({ kind: "reserved" });
    },
  },
];

export const scheduleSettleCases = (): readonly ContractCase<ScheduleRepository>[] => SETTLE_CASES;
