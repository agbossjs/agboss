import { expect } from "vitest";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import { minutes } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import {
  APPLICATION,
  at,
  claimedNow,
  claimOf,
  clockTo,
  declared,
  definitionOf,
  dueAt,
  FIRE,
  goingOn,
  KEY,
  LATER_FIRE,
  recordIn,
  RESERVED,
  reservedIn,
} from "./schedule-data.js";

const GIVEN_UP = { ...RESERVED, isGivenUp: true } as const;

/** What may happen to a schedule between the decision and its commit. */
const CHANGES: readonly (readonly [string, (store: ScheduleRepository) => Promise<unknown>])[] = [
  ["declared with another cadence", (store) => declared(store, { cadence: "every 600000 ms" })],
  ["paused", (store) => store.pause(KEY)],
  [
    "paused and resumed with a catch-up",
    async (store) => {
      await store.pause(KEY);
      await store.resume(KEY, { catchesUp: true });
    },
  ],
  [
    "disabled and enabled again",
    async (store) => {
      await store.declare(APPLICATION, [definitionOf({ isEnabled: false })]);
      await declared(store, dueAt(0));
    },
  ],
];

/** A reserved slot that never fires (#1615): the decision is in the store before anybody cancels its execution. */
const GIVE_UP_CASES: readonly ContractCase<ScheduleRepository>[] = [
  {
    name: "a reservation is given up under its claim, which goes on: the same claimer says it again, and commits",
    run: async ({ first, second }) => {
      const claim = await reservedIn(first);

      expect(await first.giveUpReservation(claim)).toBe("given-up");

      expect((await recordIn(second)).reserved).toEqual(GIVEN_UP);
      expect(await first.giveUpReservation(claim)).toBe("given-up");
      expect(await first.commitEvaluation(claim, goingOn(1, { givenUp: FIRE }))).toBe("committed");
      expect((await recordIn(second)).reserved).toBeUndefined();
    },
  },
  {
    name: "whoever lost its claim gives nothing up: the next claimer's reservation stands, and fires",
    run: async ({ clock, first, second }) => {
      const lost = await reservedIn(first);
      await clockTo(clock, 5);
      const { claim } = await claimedNow(second);

      expect(await first.giveUpReservation(lost)).toBe("claim-lost");

      expect((await recordIn(second)).reserved).toEqual(RESERVED);
      expect(await second.reserveFire(claim, FIRE)).toEqual({ kind: "reserved" });
    },
  },
  {
    name: "an execution that was given up is reserved by nobody again, its own claimer and the next one, and no pause holds it",
    run: async ({ clock, first, second }) => {
      const claim = await reservedIn(first);
      await first.giveUpReservation(claim);
      expect(await first.reserveFire(claim, FIRE)).toMatchObject({ kind: "reservation-open" });

      await clockTo(clock, 5);
      const next = await claimedNow(second);
      expect(next.record.reserved).toEqual(GIVEN_UP);
      expect(await second.reserveFire(next.claim, FIRE)).toMatchObject({
        kind: "reservation-open",
      });
      await second.pause(KEY);
      const paused = await claimedNow(second);
      expect(await second.holdReservation(paused.claim)).toBe("nothing-to-hold");
      expect((await recordIn(first)).reserved).toEqual(GIVEN_UP);
    },
  },
  ...CHANGES.map(([how, change]): ContractCase<ScheduleRepository> => ({
    name: `the decision stays on a schedule that is ${how}`,
    run: async ({ first, second }) => {
      await first.giveUpReservation(await reservedIn(first));

      await change(second);

      const { claim, record } = await claimedNow(first);
      expect(record.reserved).toEqual(GIVEN_UP);
      expect(await first.commitEvaluation(claim, goingOn(0, { givenUp: FIRE }))).toBe("committed");
      expect((await recordIn(second)).reserved).toBeUndefined();
    },
  })),
  {
    name: "without a reservation there is nothing to give up, and the next one is a new one",
    run: async ({ first }) => {
      await declared(first);
      const { claim } = await claimedNow(first);
      expect(await first.giveUpReservation(claim)).toBe("nothing-reserved");

      await first.reserveFire(claim, FIRE);
      await first.giveUpReservation(claim);
      await first.commitEvaluation(claim, goingOn(0, { givenUp: FIRE }));
      const next = await claimedNow(first);
      expect(await first.reserveFire(next.claim, LATER_FIRE)).toEqual({ kind: "reserved" });
      expect((await recordIn(first)).reserved).toEqual({ ...RESERVED, ...LATER_FIRE, skipped: {} });
    },
  },
  {
    name: "a claim says until when it holds, by the store's time: until then nobody else has the schedule",
    run: async ({ clock, first, second }) => {
      await declared(first);
      const { claimedAt, claimedUntil } = await claimedNow(first);

      expect(claimedAt).toEqual(clock.now());
      expect(claimedUntil).toEqual(new Date(claimedAt.getTime() + minutes(1)));
      await clock.advance(minutes(0.5));
      expect(await second.claimDue(APPLICATION, claimOf())).toEqual([]);
      await clockTo(clock, 1);
      const next = await claimedNow(second);
      expect(next.claimedUntil).toEqual(at(2));
    },
  },
];

export const scheduleGiveUpCases = (): readonly ContractCase<ScheduleRepository>[] => GIVE_UP_CASES;
