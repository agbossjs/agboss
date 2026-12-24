import { expect } from "vitest";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import { ScheduleOverlapPolicy } from "../../schedules/schedule-policies.js";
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
  OTHER_APPLICATION,
  recordIn,
} from "./schedule-data.js";

/** What a build's declaration does to the rows (#1615). */
const DECLARE_CASES: readonly ContractCase<ScheduleRepository>[] = [
  {
    name: "a declared schedule is read back as it was, on either instance and only in its application",
    run: async ({ first, second }) => {
      await first.declare(
        APPLICATION,
        [definitionOf(), definitionOf({ schedule: "hourly-schedule", nextFireAt: undefined })],
        OLD_BUILD,
      );

      const [hourly, nightly] = await second.list(APPLICATION);

      expect(nightly).toMatchObject({
        ...definitionOf(),
        application: APPLICATION,
        isPaused: false,
        build: OLD_BUILD,
      });
      expect(hourly?.schedule).toBe("hourly-schedule");
      expect(hourly?.nextFireAt).toBeUndefined();
      expect(await second.list(OTHER_APPLICATION)).toEqual([]);
    },
  },
  {
    name: "declared again as it is, a schedule keeps its next slot, its pause and what it runs",
    run: async ({ first, second }) => {
      await declared(first);
      const { claim } = await claimedAt(first, at(0));
      await first.commitEvaluation(claim, {
        nextFireAt: at(1),
        activeExecutionId: "e-1",
        bufferedSlotAt: at(0),
      });
      await first.pause(KEY, "a holiday");

      await declared(second, { nextFireAt: at(9) });

      expect(await recordIn(first)).toMatchObject({
        nextFireAt: at(1),
        activeExecutionId: "e-1",
        bufferedSlotAt: at(0),
        isPaused: true,
        pauseReason: "a holiday",
      });
    },
  },
  {
    name: "an earlier next slot of the same cadence is taken — a calendar that opens earlier —, one looked at already is not",
    run: async ({ first }) => {
      await declared(first, { nextFireAt: at(9) });
      await declared(first, { nextFireAt: at(3) });
      expect((await recordIn(first)).nextFireAt).toEqual(at(3));

      const { claim } = await claimedAt(first, at(3));
      await first.commitEvaluation(claim, {
        nextFireAt: at(9),
        lastSlotAt: at(3),
        activeExecutionId: undefined,
        bufferedSlotAt: undefined,
      });
      await declared(first, { nextFireAt: at(3) });
      expect((await recordIn(first)).nextFireAt).toEqual(at(9));
      await declared(first, { nextFireAt: undefined });
      expect((await recordIn(first)).nextFireAt).toEqual(at(9));

      const last = await claimedAt(first, at(9));
      await first.commitEvaluation(last.claim, {
        nextFireAt: undefined,
        activeExecutionId: undefined,
        bufferedSlotAt: undefined,
      });
      await declared(first, { nextFireAt: at(4) });
      expect((await recordIn(first)).nextFireAt).toEqual(at(4));
    },
  },
  {
    name: "a new cadence, a new zone or a schedule enabled again takes the declaration's next slot",
    run: async ({ first }) => {
      await declared(first);
      await declared(first, { cadence: "every 600000 ms", nextFireAt: at(10) });
      expect((await recordIn(first)).nextFireAt).toEqual(at(10));

      await declared(first, {
        cadence: "every 600000 ms",
        timeZone: "Europe/Berlin",
        nextFireAt: at(20),
      });
      expect((await recordIn(first)).nextFireAt).toEqual(at(20));

      const disabled = { cadence: "every 600000 ms", timeZone: "Europe/Berlin", isEnabled: false };
      await declared(first, { ...disabled, nextFireAt: at(30) });
      await declared(first, { ...disabled, isEnabled: true, nextFireAt: at(40) });
      expect((await recordIn(first)).nextFireAt).toEqual(at(40));
    },
  },
  {
    name: "a schedule no longer declared is disabled, and fires no more",
    run: async ({ first }) => {
      await declared(first);

      await first.declare(APPLICATION, []);

      expect((await recordIn(first)).isEnabled).toBe(false);
      expect(await first.claimDue(APPLICATION, claimAt(at(5)))).toEqual([]);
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

      const old = await first.claimDue(APPLICATION, claimAt(at(0), { build: OLD_BUILD }));
      const none = await first.claimDue(APPLICATION, claimAt(at(0)));
      const own = await second.claimDue(APPLICATION, claimAt(at(0), { build: NEW_BUILD }));

      expect([old.length, none.length, own.length]).toEqual([0, 0, 1]);
    },
  },
  {
    name: "a changed definition ends the evaluation under way: what it decided is of the old one",
    run: async ({ first, second }) => {
      await declared(first);
      const { claim } = await claimedAt(first, at(0));

      await declared(second, { overlapPolicy: ScheduleOverlapPolicy.BufferOne });

      expect(await first.reserveFire(claim, { slotAt: at(0), executionId: "e-1" })).toEqual({
        kind: "claim-lost",
      });
      expect((await claimedAt(second, at(0))).record.overlapPolicy).toBe(
        ScheduleOverlapPolicy.BufferOne,
      );
    },
  },
  {
    name: "a schedule that moves to another tenant forgets what ran for the first, and stays paused",
    run: async ({ first }) => {
      await declared(first);
      const { claim } = await claimedAt(first, at(0));
      await first.commitEvaluation(claim, {
        nextFireAt: at(1),
        activeExecutionId: "e-1",
        bufferedSlotAt: at(0),
      });
      await first.pause(KEY, "a holiday");

      await declared(first, { tenantId: "t-2", nextFireAt: at(3) });

      const record = await recordIn(first);
      expect(record).toMatchObject({ tenantId: "t-2", isPaused: true, nextFireAt: at(3) });
      expect(record.activeExecutionId).toBeUndefined();
      expect(record.bufferedSlotAt).toBeUndefined();
    },
  },
];

export const scheduleDeclareCases = (): readonly ContractCase<ScheduleRepository>[] =>
  DECLARE_CASES;
