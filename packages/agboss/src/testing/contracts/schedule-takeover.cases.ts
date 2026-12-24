import { expect } from "vitest";
import type {
  ScheduleBuild,
  ScheduleClaim,
  ScheduleRepository,
} from "../../infrastructure/schedule.repository.js";
import { ScheduleOverlapPolicy } from "../../schedules/schedule-policies.js";
import type { ContractCase } from "./define.js";
import {
  APPLICATION,
  at,
  claimedNames,
  claimedNow,
  clockTo,
  declared,
  definitionOf,
  dueAt,
  FIRE,
  goingOn,
  KEY,
  NEW_BUILD,
  OLD_BUILD,
  recordIn,
  RESERVED,
  SKIPPED,
} from "./schedule-data.js";

const BUFFERING = { overlapPolicy: ScheduleOverlapPolicy.BufferOne };

/** A build that was rolled back is gone; the older one, told so, runs its own schedules again (#1615). */
const TAKEOVER_CASES: readonly ContractCase<ScheduleRepository>[] = [
  {
    name: "an older build takes the rows of the rolled-back one with its own definition, and the row says from whom",
    run: async ({ clock, first, second }) => {
      await first.declare(APPLICATION, [definitionOf({ cadence: "every 1 ms" })], NEW_BUILD);

      const outcome = await second.declare(APPLICATION, [definitionOf(dueAt(7))], OLD_BUILD, {
        rolledBack: [NEW_BUILD],
      });

      expect(outcome).toEqual({
        takenOver: [{ schedule: KEY.schedule, from: NEW_BUILD }],
        refused: [],
        // the newer build's slot had come: it waits for the next evaluation
        dropped: [],
      });
      const record = await recordIn(first);
      expect(record).toMatchObject({
        cadence: definitionOf().cadence,
        passedSlotAt: at(0),
        ...dueAt(7),
        build: OLD_BUILD,
        takeover: { from: NEW_BUILD },
      });
      expect(record.takeover?.at).toEqual(at(0));
      await clockTo(clock, 7);
      expect(await claimedNames(first, { build: NEW_BUILD })).toEqual([]);
      expect(await claimedNames(first, { build: OLD_BUILD })).toEqual([KEY.schedule]);
    },
  },
  {
    name: "a takeover keeps the slot that is due, the pause and what runs; it stops what only the newer build had",
    run: async ({ first }) => {
      await first.declare(
        APPLICATION,
        [definitionOf(BUFFERING), definitionOf({ schedule: "added-schedule", ...dueAt(5) })],
        NEW_BUILD,
      );
      const { claim } = await claimedNow(first, NEW_BUILD);
      await first.commitEvaluation(
        claim,
        goingOn(1, { activeExecutionId: "e-1", bufferedSlotAt: at(0) }),
      );

      const { takenOver } = await first.declare(
        APPLICATION,
        [definitionOf({ ...BUFFERING, ...dueAt(9) })],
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
        ...dueAt(1),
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
    name: "a fire a stopped schedule left open goes to the build that declares next, a rolled-back one's too",
    run: async ({ first, second }) => {
      const claimed = async (build: ScheduleBuild): Promise<ScheduleClaim> => {
        const { claim, record } = await claimedNow(first, build);
        expect(record).toMatchObject({ isEnabled: false, reserved: RESERVED });
        return claim;
      };
      await first.declare(APPLICATION, [definitionOf()], OLD_BUILD);
      await first.reserveFire((await claimedNow(first, OLD_BUILD)).claim, {
        ...FIRE,
        skipped: SKIPPED,
      });
      await first.declare(APPLICATION, [], OLD_BUILD);

      await second.declare(APPLICATION, [], NEW_BUILD);
      const lost = await claimed(NEW_BUILD);

      const outcome = await second.declare(APPLICATION, [], OLD_BUILD, { rolledBack: [NEW_BUILD] });
      expect(outcome.takenOver).toEqual([{ schedule: KEY.schedule, from: NEW_BUILD }]);
      const claim = await claimed(OLD_BUILD);
      const over = { ...goingOn(0), nextFireAt: undefined, nextSlotAt: undefined, givenUp: FIRE };
      expect(await first.commitEvaluation(lost, over)).toBe("claim-lost");
      expect(await first.commitEvaluation(claim, over)).toBe("committed");
      expect(await first.countDue(APPLICATION)).toBe(0);
    },
  },
  {
    name: "a slot the rolled-back build fired stays fired",
    run: async ({ first }) => {
      await first.declare(APPLICATION, [definitionOf()], NEW_BUILD);
      const { claim } = await claimedNow(first, NEW_BUILD);
      await first.commitEvaluation(claim, goingOn(0, { fired: { ...FIRE, firedAt: at(0) } }));

      await first.declare(APPLICATION, [definitionOf()], OLD_BUILD, { rolledBack: [NEW_BUILD] });

      const taken = await claimedNow(first, OLD_BUILD);
      expect(await first.reserveFire(taken.claim, { ...FIRE, executionId: "e-2" })).toEqual({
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
        dropped: [],
      });
      expect((await recordIn(first)).takeover).toBeUndefined();
    },
  },
];

export const scheduleTakeoverCases = (): readonly ContractCase<ScheduleRepository>[] =>
  TAKEOVER_CASES;
