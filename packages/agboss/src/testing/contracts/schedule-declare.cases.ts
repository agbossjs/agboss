import { expect } from "vitest";
import type {
  ScheduleDefinition,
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
  evaluated,
  FIRE,
  goingOn,
  KEY,
  NEW_BUILD,
  OLD_BUILD,
  OTHER_APPLICATION,
  recordIn,
} from "./schedule-data.js";

/** What a declaration may say otherwise than the one before; each ends the evaluation under way. */
const CHANGES: readonly Partial<ScheduleDefinition>[] = [
  { cadence: "every 600000 ms" },
  { timeZone: "Europe/Berlin" },
  { calendar: "opening-hours Skip 366 d" },
  { start: "another-start" },
  { workflow: "another-workflow" },
  { overlapPolicy: ScheduleOverlapPolicy.BufferOne },
  { tenantId: "t-2" },
  { isEnabled: false },
];

/** What a build's declaration does to the rows (#1615). */
const DECLARE_CASES: readonly ContractCase<ScheduleRepository>[] = [
  {
    name: "a declared schedule is read back as it was, on either instance and only in its application",
    run: async ({ first, second }) => {
      const searching = {
        ...{ nextFireAt: at(0), nextSlotAt: undefined },
        search: { slotAt: new Date(at(7).getTime() + 1), until: at(9) },
      };
      await first.declare(
        APPLICATION,
        [definitionOf(), definitionOf({ schedule: "hourly-schedule", ...searching })],
        OLD_BUILD,
      );

      const [hourly, nightly] = await second.list(APPLICATION);

      expect(nightly).toMatchObject({
        ...definitionOf(),
        application: APPLICATION,
        isPaused: false,
        build: OLD_BUILD,
      });
      expect(hourly).toMatchObject({ schedule: "hourly-schedule", search: searching.search });
      expect(hourly?.nextSlotAt).toBeUndefined();
      expect(await second.list(OTHER_APPLICATION)).toEqual([]);
    },
  },
  {
    name: "declared again as it is, a schedule keeps its next slot, its pause and what it runs",
    run: async ({ first, second }) => {
      const policy = { overlapPolicy: ScheduleOverlapPolicy.BufferOne };
      await evaluated(
        first,
        goingOn(1, { activeExecutionId: "e-1", bufferedSlotAt: at(0) }),
        policy,
      );
      await first.pause(KEY, "a holiday");

      await declared(second, { ...policy, ...dueAt(9) });

      expect(await recordIn(first)).toMatchObject({
        ...dueAt(1),
        activeExecutionId: "e-1",
        bufferedSlotAt: at(0),
        isPaused: true,
        pauseReason: "a holiday",
      });
    },
  },
  {
    name: "declared again as it is, a schedule is not taken from the instance that evaluates it",
    run: async ({ first, second }) => {
      await declared(first);
      const { claim } = await claimedNow(first);

      await declared(second, dueAt(1));

      expect(await claimedNames(second)).toEqual([]);
      expect(await first.reserveFire(claim, FIRE)).toEqual({ kind: "reserved" });
    },
  },
  {
    name: "a schedule no longer declared is disabled, and fires no more",
    run: async ({ clock, first }) => {
      await declared(first);

      await first.declare(APPLICATION, []);
      await clockTo(clock, 5);

      expect((await recordIn(first)).isEnabled).toBe(false);
      expect((await recordIn(first)).nextFireAt).toBeUndefined();
      expect(await claimedNames(first)).toEqual([]);
      expect(await first.countDue(APPLICATION)).toBe(0);
    },
  },
  {
    name: "an older build, or one without a sequence, never writes over a newer one's rows, nor disables them",
    run: async ({ first, second }) => {
      await first.declare(APPLICATION, [definitionOf()], NEW_BUILD);

      await second.declare(APPLICATION, [definitionOf({ cadence: "every 1 ms" })], OLD_BUILD);
      await second.declare(APPLICATION, [definitionOf({ cadence: "every 2 ms" })]);
      await second.declare(APPLICATION, [], OLD_BUILD);

      expect(await recordIn(first)).toMatchObject({
        cadence: definitionOf().cadence,
        isEnabled: true,
        build: NEW_BUILD,
      });
    },
  },
  {
    name: "a newer build takes the row over, and the older one's instances claim it no more",
    run: async ({ first, second }) => {
      await first.declare(APPLICATION, [definitionOf()], OLD_BUILD);
      await second.declare(APPLICATION, [definitionOf()], NEW_BUILD);

      expect(await claimedNames(first, { build: OLD_BUILD })).toEqual([]);
      expect(await claimedNames(first)).toEqual([]);
      expect(await claimedNames(second, { build: NEW_BUILD })).toEqual([KEY.schedule]);
    },
  },
  ...CHANGES.map((change): ContractCase<ScheduleRepository> => ({
    name: `a changed ${Object.keys(change).join()} ends the evaluation under way: what it decided is of the old definition`,
    run: async ({ first, second }) => {
      await declared(first);
      const { claim } = await claimedNow(first);

      await declared(second, change);

      expect(await first.reserveFire(claim, FIRE)).toEqual({ kind: "claim-lost" });
      expect(
        await first.commitEvaluation(claim, goingOn(1, { fired: { ...FIRE, firedAt: at(0) } })),
      ).toBe("claim-lost");
      expect(await recordIn(second)).toMatchObject(change);
      // the next claimer does not wait for the old claim to run out
      expect(await claimedNames(second)).toEqual(change.isEnabled === false ? [] : [KEY.schedule]);
    },
  })),
  {
    name: "a schedule that moves to another tenant forgets what ran for the first, and stays paused",
    run: async ({ first }) => {
      await evaluated(first, goingOn(1, { lastSlotAt: at(0), activeExecutionId: "e-1" }));
      await first.pause(KEY, "a holiday");

      await declared(first, { tenantId: "t-2", ...dueAt(3) });

      const record = await recordIn(first);
      expect(record).toMatchObject({ tenantId: "t-2", isPaused: true, ...dueAt(3) });
      expect(record).toMatchObject({ lastSlotAt: at(0) });
      expect(record.activeExecutionId).toBeUndefined();
    },
  },
  {
    name: "an instant that is an invalid Date is refused, and nothing is written",
    run: async ({ first }) => {
      const none = new Date(Number.NaN);
      await expect(
        first.declare(APPLICATION, [definitionOf({ nextFireAt: none })]),
      ).rejects.toThrow(/invalid Date/);
      expect(await first.list(APPLICATION)).toEqual([]);

      await declared(first);
      const { claim } = await claimedNow(first);
      await expect(first.reserveFire(claim, { ...FIRE, slotAt: none })).rejects.toThrow(
        /invalid Date/,
      );
      for (const field of ["nextFireAt", "nextSlotAt", "lastSlotAt", "bufferedSlotAt"])
        await expect(
          first.commitEvaluation(claim, { ...goingOn(1), [field]: none }),
        ).rejects.toThrow(/invalid Date/);
      expect(await recordIn(first)).toMatchObject(dueAt(0));
      expect(await first.commitEvaluation(claim, goingOn(1))).toBe("committed");
    },
  },
];

export const scheduleDeclareCases = (): readonly ContractCase<ScheduleRepository>[] =>
  DECLARE_CASES;
