import { expect } from "vitest";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import { ScheduleOverlapPolicy } from "../../schedules/schedule-policies.js";
import { minutes, ms } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import {
  APPLICATION,
  at,
  claimedNames,
  claimedNow,
  claimOf,
  clockTo,
  declared,
  definitionOf,
  dueAt,
  evaluated,
  FIRE,
  goingOn,
  KEY,
  LATER_FIRE,
  NEW_BUILD,
  recordIn,
  RESERVED,
  reservedIn,
} from "./schedule-data.js";

/** Whose turn it is to evaluate a schedule (#1615): one instance at a time, until its claim is over. */
const CLAIM_CASES: readonly ContractCase<ScheduleRepository>[] = [
  {
    name: "only a schedule whose slot has come is claimed, the longest due first, no more than asked",
    run: async ({ clock, first }) => {
      await first.declare(APPLICATION, [
        definitionOf({ schedule: "late-schedule", ...dueAt(2) }),
        definitionOf({ schedule: "later-schedule", ...dueAt(3) }),
        definitionOf({
          schedule: "never-schedule",
          ...{ nextFireAt: undefined, nextSlotAt: undefined },
        }),
        definitionOf(dueAt(1)),
      ]);
      await clock.advance(ms(59_999));
      expect(await claimedNames(first)).toEqual([]);
      expect(await first.countDue(APPLICATION)).toBe(0);

      await clockTo(clock, 3);

      expect(await first.countDue(APPLICATION)).toBe(3);
      expect(await claimedNames(first, { limit: 2 })).toEqual([KEY.schedule, "late-schedule"]);
    },
  },
  {
    name: "a claim says the store's time: what the claimer takes for now, whatever its own clock says",
    run: async ({ clock, first, second }) => {
      await declared(first);
      await clockTo(clock, 2);

      expect((await claimedNow(second)).claimedAt).toEqual(at(2));
    },
  },
  {
    name: "claimers racing for one schedule: one gets it",
    run: async ({ first, second }) => {
      await declared(first);

      const claims = await Promise.all(
        Array.from({ length: 8 }, (_, one) =>
          (one % 2 === 0 ? first : second).claimDue(APPLICATION, claimOf()),
        ),
      );

      expect(claims.flat()).toHaveLength(1);
    },
  },
  {
    name: "a schedule the claimer leaves alone is not claimed, the next one is",
    run: async ({ clock, first }) => {
      await first.declare(APPLICATION, [
        definitionOf(),
        definitionOf({ schedule: "other-schedule", ...dueAt(1) }),
      ]);
      await clockTo(clock, 1);

      expect(await claimedNames(first, { limit: 1, except: [KEY.schedule] })).toEqual([
        "other-schedule",
      ]);
    },
  },
  {
    name: "each schedule is held as long as its claimer says, the others no longer",
    run: async ({ clock, first, second }) => {
      await first.declare(APPLICATION, [
        definitionOf(),
        definitionOf({ schedule: "slow-schedule" }),
      ]);
      await claimedNames(first, {
        holdFor: (schedule) => minutes(schedule === "slow-schedule" ? 9 : 1),
      });

      await clockTo(clock, 1);
      expect(await claimedNames(second)).toEqual([KEY.schedule]);
      await clockTo(clock, 9);
      expect(await claimedNames(second)).toEqual([KEY.schedule, "slow-schedule"]);
    },
  },
  {
    name: "a claim that ran out is taken again, and its first holder then writes nothing, the ledger included",
    run: async ({ clock, first, second }) => {
      await declared(first);
      const stale = await claimedNow(first);
      await clock.advance(ms(59_999));
      expect(await claimedNames(second)).toEqual([]);
      await clockTo(clock, 1);
      const taken = await claimedNow(second);

      expect(taken.claim.token).toBeGreaterThan(stale.claim.token);
      expect(await first.reserveFire(stale.claim, FIRE)).toEqual({ kind: "claim-lost" });
      expect(await first.holdReservation(stale.claim)).toBe("claim-lost");
      expect(
        await first.commitEvaluation(
          stale.claim,
          goingOn(9, { fired: { ...FIRE, firedAt: at(1) } }),
        ),
      ).toBe("claim-lost");
      expect((await recordIn(second)).nextFireAt).toEqual(at(0));
      expect(await second.reserveFire(taken.claim, { ...FIRE, executionId: "e-2" })).toEqual({
        kind: "reserved",
      });
    },
  },
  {
    name: "a claim is over with its commit: it reserves and commits nothing more",
    run: async ({ first }) => {
      await declared(first);
      const { claim } = await claimedNow(first);
      await first.commitEvaluation(claim, goingOn(1));

      expect(await first.reserveFire(claim, LATER_FIRE)).toEqual({ kind: "claim-lost" });
      expect(await first.commitEvaluation(claim, goingOn(9))).toBe("claim-lost");
      expect(await recordIn(first)).toMatchObject({ nextFireAt: at(1) });
      expect((await recordIn(first)).reserved).toBeUndefined();
    },
  },
  {
    name: "an open reservation alone is due, first of all, and waits for a worker",
    run: async ({ clock, first, second }) => {
      await reservedIn(first);
      const fast = { cadence: "every 600000 ms", ...dueAt(90) };
      await first.declare(APPLICATION, [
        definitionOf(fast),
        definitionOf({ schedule: "a-schedule", ...dueAt(1) }),
      ]);
      await clockTo(clock, 2);

      // the slot it reserved is no longer a slot of the row
      expect((await recordIn(second)).nextFireAt).toEqual(at(90));
      expect(await second.countDue(APPLICATION)).toBe(2);
      expect(await claimedNames(second, { limit: 1 })).toEqual([KEY.schedule]);
      expect((await recordIn(second)).reserved).toEqual(RESERVED);
    },
  },
  {
    name: "a slot buffered behind a running execution is looked at after all others, and waits for no worker",
    run: async ({ clock, first }) => {
      const buffering = { overlapPolicy: ScheduleOverlapPolicy.BufferOne };
      const slot = { lastSlotAt: at(0), bufferedSlotAt: at(0) };
      const waiting = goingOn(60, { activeExecutionId: "e-1", ...slot });
      await evaluated(first, waiting, buffering);
      await first.declare(APPLICATION, [
        definitionOf(buffering),
        definitionOf({ schedule: "other-schedule", ...dueAt(1) }),
      ]);
      await clockTo(clock, 1);

      expect(await first.countDue(APPLICATION)).toBe(1);
      expect(await claimedNames(first, { limit: 1 })).toEqual(["other-schedule"]);
      expect((await claimedNow(first)).record.bufferedSlotAt).toEqual(at(0));
    },
  },
  {
    name: "a buffered slot with no execution before it waits for a worker",
    run: async ({ first }) => {
      await evaluated(first, goingOn(60, { bufferedSlotAt: at(0) }));

      expect(await first.countDue(APPLICATION)).toBe(1);
    },
  },
  {
    name: "a claimer of another build with the same sequence, or of the same id with another one, gets nothing",
    run: async ({ first }) => {
      await first.declare(APPLICATION, [definitionOf()], NEW_BUILD);

      for (const build of [
        { ...NEW_BUILD, buildId: "another" },
        { ...NEW_BUILD, buildSequence: 3 },
      ])
        expect(await claimedNames(first, { build })).toEqual([]);
      expect(await claimedNames(first, { build: NEW_BUILD })).toEqual([KEY.schedule]);
    },
  },
];

export const scheduleClaimCases = (): readonly ContractCase<ScheduleRepository>[] => CLAIM_CASES;
