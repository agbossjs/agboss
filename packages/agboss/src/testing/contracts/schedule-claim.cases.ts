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
  recordIn,
} from "./schedule-data.js";

/** Whose turn it is to evaluate a schedule (#1615): one instance at a time, until its claim is over. */
const CLAIM_CASES: readonly ContractCase<ScheduleRepository>[] = [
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
    name: "a schedule the claimer leaves alone is not claimed, the next one is",
    run: async ({ first }) => {
      await first.declare(APPLICATION, [
        definitionOf(),
        definitionOf({ schedule: "other-schedule", nextFireAt: at(1) }),
      ]);

      const due = await first.claimDue(
        APPLICATION,
        claimAt(at(1), { limit: 1, except: ["nightly-schedule"] }),
      );

      expect(due.map(({ record }) => record.schedule)).toEqual(["other-schedule"]);
    },
  },
  {
    name: "each schedule is held as long as its claimer says, the others no longer",
    run: async ({ first, second }) => {
      await first.declare(APPLICATION, [
        definitionOf(),
        definitionOf({ schedule: "slow-schedule" }),
      ]);
      const until = (schedule: string): Date => at(schedule === "slow-schedule" ? 9 : 1);
      await first.claimDue(APPLICATION, claimAt(at(0), { until }));

      const taken = await second.claimDue(APPLICATION, claimAt(at(1)));
      const late = await second.claimDue(APPLICATION, claimAt(at(9)));

      expect(taken.map(({ record }) => record.schedule)).toEqual(["nightly-schedule"]);
      expect(late.map(({ record }) => record.schedule).sort()).toEqual([
        "nightly-schedule",
        "slow-schedule",
      ]);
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
];

export const scheduleClaimCases = (): readonly ContractCase<ScheduleRepository>[] => CLAIM_CASES;
