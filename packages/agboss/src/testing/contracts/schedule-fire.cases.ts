import { expect } from "vitest";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import type { ContractCase } from "./define.js";
import {
  APPLICATION,
  at,
  claimAt,
  claimedAt,
  declared,
  definitionOf,
  KEY,
  recordIn,
} from "./schedule-data.js";

/** The claims and the fires of the schedules (#1615): each slot once, whoever crashed on the way. */
export const scheduleFireCases = (): readonly ContractCase<ScheduleRepository>[] => [
  {
    name: "only a schedule whose slot has come is claimed, the longest due first, no more than asked",
    run: async ({ first }) => {
      await first.declare(APPLICATION, [
        definitionOf({ schedule: "late-schedule", nextFireAt: at(2) }),
        definitionOf({ schedule: "later-schedule", nextFireAt: at(3) }),
        definitionOf({ schedule: "never-schedule", nextFireAt: undefined }),
        definitionOf({ nextFireAt: at(1) }),
      ]);
      const early = await first.claimDue(APPLICATION, claimAt(new Date(at(1).getTime() - 1)));
      const due = await first.claimDue(APPLICATION, claimAt(at(3), { limit: 2 }));

      expect(early).toEqual([]);
      expect(due.map(({ record }) => record.schedule)).toEqual([
        "nightly-schedule",
        "late-schedule",
      ]);
    },
  },
  {
    name: "claimers racing for one schedule: one gets it",
    run: async ({ first, second }) => {
      await declared(first);

      const claims = await Promise.all(
        Array.from({ length: 8 }, (_, one) =>
          (one % 2 === 0 ? first : second).claimDue(APPLICATION, claimAt(at(0))),
        ),
      );

      expect(claims.flat()).toHaveLength(1);
    },
  },
  {
    name: "a claim that ran out is taken again, and its first holder then writes nothing",
    run: async ({ first, second }) => {
      await declared(first);
      const stale = await claimedAt(first, at(0));
      const before = await second.claimDue(APPLICATION, claimAt(new Date(at(1).getTime() - 1)));
      const taken = await claimedAt(second, at(1));

      expect(before).toEqual([]);
      expect(taken.claim.token).toBeGreaterThan(stale.claim.token);
      expect(await first.reserveFire(stale.claim, { slotAt: at(0), executionId: "e-1" })).toEqual({
        kind: "claim-lost",
      });
      expect(
        await first.commitEvaluation(stale.claim, {
          nextFireAt: at(9),
          activeExecutionId: undefined,
          bufferedSlotAt: undefined,
          fired: { slotAt: at(0), executionId: "e-1", firedAt: at(1) },
        }),
      ).toBe("claim-lost");
      expect((await recordIn(second)).nextFireAt).toEqual(at(0));
      expect(await second.reserveFire(taken.claim, { slotAt: at(0), executionId: "e-2" })).toEqual({
        kind: "reserved",
      });
    },
  },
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
    name: "a paused schedule is not due; paused while it was evaluated, it reserves nothing and stays paused",
    run: async ({ first, second }) => {
      await declared(first);
      const { claim } = await claimedAt(first, at(0));

      const paused = await second.setPaused(KEY, { isPaused: true, reason: "a holiday" });

      expect(paused).toBe("updated");
      expect(await first.reserveFire(claim, { slotAt: at(0), executionId: "e-1" })).toEqual({
        kind: "stopped",
      });
      await first.commitEvaluation(claim, {
        nextFireAt: at(1),
        activeExecutionId: undefined,
        bufferedSlotAt: undefined,
      });
      expect(await recordIn(first)).toMatchObject({ isPaused: true, pauseReason: "a holiday" });
      expect(await first.claimDue(APPLICATION, claimAt(at(5)))).toEqual([]);
      expect(await first.countDue(APPLICATION, at(5))).toBe(0);

      await second.setPaused(KEY, { isPaused: false });
      const resumed = await recordIn(first);
      expect(resumed.isPaused).toBe(false);
      expect(resumed.pauseReason).toBeUndefined();
      expect(await first.countDue(APPLICATION, at(5))).toBe(1);
      expect(await first.setPaused({ ...KEY, schedule: "no-schedule" }, { isPaused: true })).toBe(
        "unknown",
      );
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
