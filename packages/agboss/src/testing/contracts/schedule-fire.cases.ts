import { expect } from "vitest";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import type { ContractCase } from "./define.js";
import { APPLICATION, at, claimAt, claimedAt, declared, recordIn } from "./schedule-data.js";

/** The fires of the schedules (#1615): each slot once, whoever crashed on the way. */
const FIRE_CASES: readonly ContractCase<ScheduleRepository>[] = [
  {
    name: "a commit writes the decision whole, releases the claim, and the schedule is due at its next slot",
    run: async ({ first, second }) => {
      await declared(first);
      const { claim } = await claimedAt(first, at(0));
      await first.reserveFire(claim, { slotAt: at(0), executionId: "e-1" });

      const outcome = await first.commitEvaluation(claim, {
        nextFireAt: at(1),
        lastSlotAt: at(0),
        activeExecutionId: "e-1",
        bufferedSlotAt: undefined,
        fired: { slotAt: at(0), executionId: "e-1", firedAt: at(0) },
      });

      const record = await recordIn(second);
      expect(outcome).toBe("committed");
      expect(record).toMatchObject({
        nextFireAt: at(1),
        lastSlotAt: at(0),
        lastFiredAt: at(0),
        activeExecutionId: "e-1",
      });
      expect(record.reserved).toBeUndefined();
      expect(await second.claimDue(APPLICATION, claimAt(new Date(at(1).getTime() - 1)))).toEqual(
        [],
      );
      expect(await second.claimDue(APPLICATION, claimAt(at(1)))).toHaveLength(1);
    },
  },
  {
    name: "a commit that fires nothing keeps the last slot and the last fire",
    run: async ({ first }) => {
      await declared(first);
      const fire = await claimedAt(first, at(0));
      await first.commitEvaluation(fire.claim, {
        nextFireAt: at(1),
        lastSlotAt: at(0),
        activeExecutionId: "e-1",
        bufferedSlotAt: undefined,
        fired: { slotAt: at(0), executionId: "e-1", firedAt: at(0) },
      });
      const skip = await claimedAt(first, at(1));
      await first.commitEvaluation(skip.claim, {
        nextFireAt: at(2),
        activeExecutionId: undefined,
        bufferedSlotAt: undefined,
      });

      const record = await recordIn(first);
      expect(record).toMatchObject({ lastSlotAt: at(0), lastFiredAt: at(0) });
      expect(record.activeExecutionId).toBeUndefined();
    },
  },
  {
    name: "a fire reserved by an instance that died is found by the next one, with its slot and its execution id",
    run: async ({ first, second }) => {
      await declared(first);
      const dead = await claimedAt(first, at(0));
      await first.reserveFire(dead.claim, { slotAt: at(0), executionId: "e-1" });

      const { record } = await claimedAt(second, at(5));

      expect(record.reserved).toEqual({ slotAt: at(0), executionId: "e-1" });
    },
  },
  {
    name: "a reserved fire is never dropped in silence: it is fired, or given up by name, before anything else",
    run: async ({ first, second }) => {
      await declared(first);
      const dead = await claimedAt(first, at(0));
      await first.reserveFire(dead.claim, { slotAt: at(0), executionId: "e-1" });
      const { claim } = await claimedAt(second, at(5));
      const reserved = { slotAt: at(0), executionId: "e-1" };
      const moved = {
        nextFireAt: at(6),
        activeExecutionId: undefined,
        bufferedSlotAt: undefined,
      };

      const other = await second.reserveFire(claim, { slotAt: at(5), executionId: "e-2" });
      const silent = await second.commitEvaluation(claim, moved);
      const misnamed = await second.commitEvaluation(claim, {
        ...moved,
        givenUp: { ...reserved, executionId: "e-2" },
      });

      expect(other).toEqual({ kind: "reservation-open", reserved });
      expect([silent, misnamed]).toEqual(["reservation-open", "reservation-open"]);
      expect(await recordIn(first)).toMatchObject({ reserved, nextFireAt: at(0) });

      expect(await second.commitEvaluation(claim, { ...moved, givenUp: reserved })).toBe(
        "committed",
      );
      const record = await recordIn(first);
      expect(record).toMatchObject({ nextFireAt: at(6) });
      expect([record.reserved, record.lastFiredAt]).toEqual([undefined, undefined]);
    },
  },
  {
    name: "a reserved slot that another execution won is settled by a commit under the winner's id",
    run: async ({ first }) => {
      await declared(first);
      const { claim } = await claimedAt(first, at(0));
      await first.reserveFire(claim, { slotAt: at(0), executionId: "e-1" });

      const outcome = await first.commitEvaluation(claim, {
        nextFireAt: at(1),
        activeExecutionId: "e-0",
        bufferedSlotAt: undefined,
        fired: { slotAt: at(0), executionId: "e-0", firedAt: at(0) },
      });

      expect(outcome).toBe("committed");
      expect((await recordIn(first)).reserved).toBeUndefined();
    },
  },
  {
    name: "a slot in the ledger is never reserved again, whatever id asks: the answer names its execution",
    run: async ({ first, second }) => {
      await declared(first);
      const fire = await claimedAt(first, at(0));
      await first.commitEvaluation(fire.claim, {
        nextFireAt: at(0),
        activeExecutionId: undefined,
        bufferedSlotAt: undefined,
        fired: { slotAt: at(0), executionId: "e-1", firedAt: at(0) },
      });
      const again = await claimedAt(second, at(0));

      expect(await second.reserveFire(again.claim, { slotAt: at(0), executionId: "e-2" })).toEqual({
        kind: "already-fired",
        executionId: "e-1",
      });
      // a commit of the slot under another id leaves the ledger as it was
      await second.commitEvaluation(again.claim, {
        nextFireAt: at(0),
        activeExecutionId: undefined,
        bufferedSlotAt: undefined,
        fired: { slotAt: at(0), executionId: "e-2", firedAt: at(1) },
      });
      const third = await claimedAt(first, at(0));
      expect(await first.reserveFire(third.claim, { slotAt: at(0), executionId: "e-3" })).toEqual({
        kind: "already-fired",
        executionId: "e-1",
      });
    },
  },
  {
    name: "a buffered slot is due whenever anyone looks, until a commit takes it",
    run: async ({ first }) => {
      await declared(first);
      const { claim } = await claimedAt(first, at(0));
      await first.commitEvaluation(claim, {
        nextFireAt: at(60),
        activeExecutionId: "e-1",
        bufferedSlotAt: at(0),
      });

      const { record } = await claimedAt(first, at(1));

      expect(record.bufferedSlotAt).toEqual(at(0));
      expect(await first.countDue(APPLICATION, at(1))).toBe(1);
    },
  },
  {
    name: "the sweep removes the fires of slots before its cutoff, and no other",
    run: async ({ first }) => {
      await declared(first);
      for (const slot of [0, 1, 2]) {
        const { claim } = await claimedAt(first, at(slot));
        await first.commitEvaluation(claim, {
          nextFireAt: at(slot + 1),
          activeExecutionId: undefined,
          bufferedSlotAt: undefined,
          fired: { slotAt: at(slot), executionId: `e-${String(slot)}`, firedAt: at(slot) },
        });
      }

      expect(await first.deleteFiresBefore("other-application", at(9))).toBe(0);
      expect(await first.deleteFiresBefore(APPLICATION, at(1))).toBe(1);

      const { claim } = await claimedAt(first, at(9));
      expect(await first.reserveFire(claim, { slotAt: at(1), executionId: "e-9" })).toMatchObject({
        kind: "already-fired",
      });
      expect(await first.reserveFire(claim, { slotAt: at(0), executionId: "e-9" })).toEqual({
        kind: "reserved",
      });
    },
  },
];

export const scheduleFireCases = (): readonly ContractCase<ScheduleRepository>[] => FIRE_CASES;
