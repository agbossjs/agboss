import { expect } from "vitest";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import { milliseconds } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import {
  APPLICATION,
  at,
  claimedNames,
  claimedNow,
  clockTo,
  declared,
  dueAt,
  evaluated,
  FIRE,
  goingOn,
  KEY,
  OTHER_APPLICATION,
  recordIn,
  RESERVED,
  reservedIn,
} from "./schedule-data.js";

const FIRED = { ...FIRE, firedAt: at(0) };

/** The fires of the schedules (#1615): each slot once, whoever crashed on the way. */
const FIRE_CASES: readonly ContractCase<ScheduleRepository>[] = [
  {
    name: "a commit writes the decision whole, to the millisecond, and the schedule is due at its next slot",
    run: async ({ clock, first, second }) => {
      const claim = await reservedIn(first);
      const nextFireAt = new Date(at(1).getTime() + 501);
      const search = {
        slotAt: new Date(at(3).getTime() + 7),
        until: new Date(at(9).getTime() + 9),
      };

      const outcome = await first.commitEvaluation(claim, {
        ...{ nextFireAt, nextSlotAt: new Date(at(1).getTime() + 1), search },
        ...{ lastSlotAt: at(0), activeExecutionId: "e-1", bufferedSlotAt: at(0), fired: FIRED },
      });

      const record = await recordIn(second);
      expect(outcome).toBe("committed");
      expect(record).toMatchObject({
        ...{ nextFireAt, nextSlotAt: new Date(at(1).getTime() + 1), search },
        ...{ lastSlotAt: at(0), lastFiredAt: at(0) },
        ...{ activeExecutionId: "e-1", bufferedSlotAt: at(0) },
      });
      expect(record.reserved).toBeUndefined();
    },
  },
  {
    name: "a commit releases the claim: due at its next slot, not a millisecond before",
    run: async ({ clock, first, second }) => {
      await evaluated(first, goingOn(1));

      await clock.advance(milliseconds(59_999));
      expect(await claimedNames(second)).toEqual([]);
      await clockTo(clock, 1);
      expect(await claimedNames(second)).toEqual([KEY.schedule]);
    },
  },
  {
    name: "what a commit names as none is none afterwards: the next slot, the buffered one, the execution, the search",
    run: async ({ first }) => {
      const search = { slotAt: at(3), until: at(9) };
      await evaluated(
        first,
        goingOn(0, {
          search,
          activeExecutionId: "e-1",
          bufferedSlotAt: at(0),
          passedSlotAt: at(0),
        }),
      );
      const { claim } = await claimedNow(first);

      await first.commitEvaluation(claim, {
        ...goingOn(0),
        ...{ nextFireAt: undefined, nextSlotAt: undefined },
      });

      const { nextFireAt, nextSlotAt, ...record } = await recordIn(first);
      expect([nextFireAt, nextSlotAt, record.search, record.passedSlotAt]).toEqual(
        Array.from({ length: 4 }),
      );
      expect([record.activeExecutionId, record.bufferedSlotAt]).toEqual([undefined, undefined]);
      expect(await claimedNames(first)).toEqual([]);
    },
  },
  {
    name: "a commit that fires nothing keeps the last slot and the last fire, and none moves the last slot back",
    run: async ({ clock, first }) => {
      await evaluated(first, goingOn(1, { lastSlotAt: at(0), fired: FIRED }));
      await clockTo(clock, 1);
      const skip = await claimedNow(first);
      await first.commitEvaluation(skip.claim, goingOn(2));
      expect(await recordIn(first)).toMatchObject({ lastSlotAt: at(0), lastFiredAt: at(0) });

      await clockTo(clock, 2);
      const third = await claimedNow(first);
      await first.commitEvaluation(third.claim, goingOn(3, { lastSlotAt: at(2) }));
      await clockTo(clock, 3);
      const back = await claimedNow(first);
      await first.commitEvaluation(back.claim, goingOn(4, { lastSlotAt: at(1) }));
      expect((await recordIn(first)).lastSlotAt).toEqual(at(2));
    },
  },
  {
    name: "a slot that fired is a slot looked at, though the commit does not say so",
    run: async ({ first }) => {
      await evaluated(first, goingOn(1, { fired: FIRED }));

      expect((await recordIn(first)).lastSlotAt).toEqual(at(0));
    },
  },
  {
    name: "a fire reserved by an instance that died is found by the next one, with its slot, its execution id and its tenant",
    run: async ({ clock, first, second }) => {
      await reservedIn(first);
      await clockTo(clock, 5);

      expect((await claimedNow(second)).record.reserved).toEqual(RESERVED);
    },
  },
  {
    name: "a reserved fire is never dropped in silence: it is fired, or given up by name, before anything else",
    run: async ({ clock, first, second }) => {
      await reservedIn(first);
      await clockTo(clock, 5);
      const { claim } = await claimedNow(second);

      const other = await second.reserveFire(claim, { slotAt: at(5), executionId: "e-2" });
      const again = await second.reserveFire(claim, FIRE);
      const silent = await second.commitEvaluation(claim, goingOn(6));
      const misnamed = await second.commitEvaluation(
        claim,
        goingOn(6, { givenUp: { ...FIRE, executionId: "e-2" } }),
      );

      expect(other).toEqual({ kind: "reservation-open", reserved: RESERVED });
      expect(again).toEqual({ kind: "reserved" });
      expect([silent, misnamed]).toEqual(["reservation-open", "reservation-open"]);
      expect(await recordIn(first)).toMatchObject({ reserved: RESERVED, ...dueAt(0) });

      expect(await second.commitEvaluation(claim, goingOn(6, { givenUp: FIRE }))).toBe("committed");
      const record = await recordIn(first);
      expect(record).toMatchObject(dueAt(6));
      expect([record.reserved, record.lastFiredAt]).toEqual([undefined, undefined]);
    },
  },
  {
    name: "a reserved slot that another execution won is settled by a commit under the winner's id",
    run: async ({ first }) => {
      const claim = await reservedIn(first);

      const outcome = await first.commitEvaluation(
        claim,
        goingOn(1, { activeExecutionId: "e-0", fired: { ...FIRED, executionId: "e-0" } }),
      );

      expect(outcome).toBe("committed");
      expect((await recordIn(first)).reserved).toBeUndefined();
    },
  },
  {
    name: "a slot in the ledger is never reserved again, whatever id asks: the answer names its execution",
    run: async ({ first, second }) => {
      // the row is due at the slot again, as after a clock that went back
      const claim = await reservedIn(first);
      await first.commitEvaluation(claim, goingOn(0, { fired: FIRED }));
      const again = await claimedNow(second);
      const answer = { kind: "already-fired", executionId: "e-1" };

      expect(await second.reserveFire(again.claim, { ...FIRE, executionId: "e-2" })).toEqual(
        answer,
      );
      expect((await recordIn(first)).reserved).toBeUndefined();
      // a commit of the slot under another id leaves the ledger as it was
      const under = { ...FIRED, executionId: "e-2" };
      await second.commitEvaluation(again.claim, goingOn(0, { fired: under }));
      const third = await claimedNow(first);
      expect(await first.reserveFire(third.claim, { ...FIRE, executionId: "e-3" })).toEqual(answer);
    },
  },
  {
    name: "a commit whose claim is lost leaves no fire in the ledger",
    run: async ({ clock, first, second }) => {
      await declared(first);
      const stale = await claimedNow(first);
      await clockTo(clock, 1);
      const { claim } = await claimedNow(second);

      await first.commitEvaluation(stale.claim, goingOn(1, { fired: FIRED }));

      expect(await second.reserveFire(claim, FIRE)).toEqual({ kind: "reserved" });
      expect(await first.deleteFiresBefore(APPLICATION, at(9))).toBe(0);
    },
  },
  {
    name: "the sweep removes the fires of slots before its cutoff, and no other",
    run: async ({ clock, first }) => {
      await declared(first);
      for (const slot of [0, 1, 2]) {
        await clockTo(clock, slot);
        const { claim } = await claimedNow(first);
        const fired = { slotAt: at(slot), executionId: `e-${String(slot)}`, firedAt: at(slot) };
        await first.commitEvaluation(claim, goingOn(slot + 1, { fired }));
      }
      await clockTo(clock, 9);

      expect(await first.deleteFiresBefore(OTHER_APPLICATION, at(9))).toBe(0);
      expect(await first.deleteFiresBefore(APPLICATION, at(1))).toBe(1);

      const { claim } = await claimedNow(first);
      const ask = (slot: number) =>
        first.reserveFire(claim, { slotAt: at(slot), executionId: "e-9" });
      expect(await ask(1)).toMatchObject({ kind: "already-fired" });
      expect(await ask(0)).toEqual({ kind: "reserved" });
    },
  },
];

export const scheduleFireCases = (): readonly ContractCase<ScheduleRepository>[] => FIRE_CASES;
