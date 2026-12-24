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
  NEW_BUILD,
  OLD_BUILD,
  recordIn,
} from "./schedule-data.js";

/** A build that was rolled back is gone; the older one, told so, runs its own schedules again (#1615). */
const TAKEOVER_CASES: readonly ContractCase<ScheduleRepository>[] = [
  {
    name: "an older build takes the rows of the rolled-back one with its own definition, and the row says from whom",
    run: async ({ first, second }) => {
      await first.declare(APPLICATION, [definitionOf({ cadence: "every 1 ms" })], NEW_BUILD);

      const outcome = await second.declare(
        APPLICATION,
        [definitionOf({ nextFireAt: at(7) })],
        OLD_BUILD,
        { rolledBack: [NEW_BUILD] },
      );

      expect(outcome).toEqual({
        takenOver: [{ schedule: KEY.schedule, from: NEW_BUILD }],
        refused: [],
      });
      const record = await recordIn(first);
      expect(record).toMatchObject({
        cadence: definitionOf().cadence,
        nextFireAt: at(7),
        build: OLD_BUILD,
        takeover: { from: NEW_BUILD },
      });
      expect(record.takeover?.at).toBeInstanceOf(Date);
      expect(await first.claimDue(APPLICATION, claimAt(at(7), { build: NEW_BUILD }))).toEqual([]);
      expect(await first.claimDue(APPLICATION, claimAt(at(7), { build: OLD_BUILD }))).toHaveLength(
        1,
      );
    },
  },
  {
    name: "a takeover keeps the slot that is due, the pause and what runs; it stops what only the newer build had",
    run: async ({ first }) => {
      await first.declare(
        APPLICATION,
        [definitionOf(), definitionOf({ schedule: "added-schedule", nextFireAt: at(5) })],
        NEW_BUILD,
      );
      const { claim } = await claimedAt(first, at(0), NEW_BUILD);
      await first.commitEvaluation(claim, {
        nextFireAt: at(1),
        activeExecutionId: "e-1",
        bufferedSlotAt: at(0),
      });

      const { takenOver } = await first.declare(
        APPLICATION,
        [definitionOf({ nextFireAt: at(9) })],
        OLD_BUILD,
        { rolledBack: [NEW_BUILD] },
      );

      const [added, kept] = await first.list(APPLICATION);
      expect(takenOver.map(({ schedule }) => schedule).sort()).toEqual([
        "added-schedule",
        KEY.schedule,
      ]);
      expect(added).toMatchObject({ isEnabled: false, build: OLD_BUILD });
      expect(kept).toMatchObject({
        nextFireAt: at(1),
        activeExecutionId: "e-1",
        bufferedSlotAt: at(0),
      });
    },
  },
  {
    name: "only the very build named as rolled back is written over, and never by a build without a sequence",
    run: async ({ first }) => {
      await first.declare(APPLICATION, [definitionOf()], NEW_BUILD);
      const others = [
        { ...NEW_BUILD, buildId: "build-3" },
        { ...NEW_BUILD, buildSequence: 3 },
      ];

      const wrong = await first.declare(APPLICATION, [definitionOf()], OLD_BUILD, {
        rolledBack: others,
      });
      const unranked = await first.declare(APPLICATION, [definitionOf()], undefined, {
        rolledBack: [NEW_BUILD],
      });

      expect([wrong.takenOver, unranked.takenOver]).toEqual([[], []]);
      expect((await recordIn(first)).build).toEqual(NEW_BUILD);
    },
  },
  {
    name: "the note of a takeover stays while the same build declares again, and goes when the newer one is back",
    run: async ({ first, second }) => {
      await first.declare(APPLICATION, [definitionOf()], NEW_BUILD);
      await second.declare(APPLICATION, [definitionOf()], OLD_BUILD, { rolledBack: [NEW_BUILD] });

      const again = await second.declare(APPLICATION, [definitionOf()], OLD_BUILD);
      expect(again.takenOver).toEqual([]);
      expect((await recordIn(first)).takeover?.from).toEqual(NEW_BUILD);

      await first.declare(APPLICATION, [definitionOf()], NEW_BUILD);
      const back = await recordIn(first);
      expect(back.build).toEqual(NEW_BUILD);
      expect(back.takeover).toBeUndefined();
    },
  },
  {
    name: "a slot the rolled-back build fired stays fired",
    run: async ({ first }) => {
      await first.declare(APPLICATION, [definitionOf()], NEW_BUILD);
      const { claim } = await claimedAt(first, at(0), NEW_BUILD);
      await first.commitEvaluation(claim, {
        nextFireAt: at(0),
        activeExecutionId: undefined,
        bufferedSlotAt: undefined,
        fired: { slotAt: at(0), executionId: "e-1", firedAt: at(0) },
      });

      await first.declare(APPLICATION, [definitionOf()], OLD_BUILD, { rolledBack: [NEW_BUILD] });

      const taken = await claimedAt(first, at(0), OLD_BUILD);
      expect(await first.reserveFire(taken.claim, { slotAt: at(0), executionId: "e-2" })).toEqual({
        kind: "already-fired",
        executionId: "e-1",
      });
    },
  },
  {
    name: "a declaration that takes nothing over answers so",
    run: async ({ first }) => {
      await declared(first);

      expect(await first.declare(APPLICATION, [definitionOf()], OLD_BUILD)).toEqual({
        takenOver: [],
        refused: [],
      });
      expect((await recordIn(first)).takeover).toBeUndefined();
    },
  },
];

export const scheduleTakeoverCases = (): readonly ContractCase<ScheduleRepository>[] =>
  TAKEOVER_CASES;
