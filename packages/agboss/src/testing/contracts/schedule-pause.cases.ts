import { expect } from "vitest";
import { ErasureKind } from "../../infrastructure/execution-erasure.js";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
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
  recordIn,
  RESERVED,
  reservedIn,
} from "./schedule-data.js";

const HOLIDAY = { isPaused: true, pauseReason: "a holiday" };

/** An operator's pause of a schedule and what lifting it leaves (#1615). */
const PAUSE_CASES: readonly ContractCase<ScheduleRepository>[] = [
  {
    name: "a paused schedule is not due, and keeps its next slot",
    run: async ({ clock, first, second }) => {
      await declared(first);

      expect(await second.pause(KEY, "a holiday")).toBe("updated");
      await clockTo(clock, 5);

      expect(await recordIn(first)).toMatchObject({ ...HOLIDAY, ...dueAt(0) });
      expect(await claimedNames(first)).toEqual([]);
      expect(await first.countDue(APPLICATION)).toBe(0);
    },
  },
  {
    name: "a pause ends the evaluation under way: it reserves nothing, writes nothing, and the pause stays",
    run: async ({ first, second }) => {
      await declared(first);
      const { claim } = await claimedNow(first);

      await second.pause(KEY, "a holiday");

      expect(await first.reserveFire(claim, FIRE)).toEqual({ kind: "claim-lost" });
      expect(await first.commitEvaluation(claim, goingOn(1))).toBe("claim-lost");
      expect(await recordIn(first)).toMatchObject({ ...HOLIDAY, ...dueAt(0) });
    },
  },
  {
    name: "a pause between a reservation and its commit: the commit is lost, the next claimer settles the fire at once",
    run: async ({ first, second }) => {
      const claim = await reservedIn(first);
      await second.pause(KEY, "a holiday");

      const fired = { ...FIRE, firedAt: at(0) };
      expect(await first.commitEvaluation(claim, goingOn(1, { fired }))).toBe("claim-lost");
      const next = await claimedNow(second);

      expect(next.record).toMatchObject({ ...HOLIDAY, reserved: RESERVED });
      expect(await second.commitEvaluation(next.claim, goingOn(1, { fired }))).toBe("committed");
      expect(await recordIn(first)).toMatchObject({ ...HOLIDAY, lastFiredAt: at(0) });
    },
  },
  {
    name: "a pause racing with a reservation and with a commit is never lost",
    run: async ({ first, second }) => {
      for (const step of ["reserve", "commit", "declare"] as const) {
        await declared(first);
        const { claim } = await claimedNow(first);
        const works = {
          reserve: () => first.reserveFire(claim, FIRE),
          commit: () => first.commitEvaluation(claim, goingOn(0)),
          declare: () => declared(first, { cadence: "every 600000 ms" }),
        };

        const [paused] = await Promise.all([second.pause(KEY, "a holiday"), works[step]()]);

        expect(paused).toBe("updated");
        expect(await recordIn(first)).toMatchObject(HOLIDAY);
        await first.resume(KEY, { catchesUp: false });
        const next = await claimedNow(first);
        const isReserved = next.record.reserved !== undefined;
        await first.commitEvaluation(next.claim, goingOn(0, isReserved ? { givenUp: FIRE } : {}));
      }
    },
  },
  {
    name: "a lifted pause names its instant and whether to catch up, until the next evaluation has read it",
    run: async ({ clock, first, second }) => {
      await declared(first);
      for (const [no, catchesUp] of [false, true].entries()) {
        await clockTo(clock, no * 5);
        await first.pause(KEY, "a holiday");
        await clockTo(clock, no * 5 + 4);

        expect(await second.resume(KEY, { catchesUp })).toBe("updated");

        const resumed = { at: at(no * 5 + 4), catchesUp };
        const lifted = await recordIn(first);
        expect(lifted).toMatchObject({ isPaused: false, resumed });
        expect(lifted.pauseReason).toBeUndefined();
        expect(await first.countDue(APPLICATION)).toBe(1);
        const { claim, record } = await claimedNow(first);
        expect(record.resumed).toEqual(resumed);
        // an evaluation that only settled a reserved fire leaves it to the next one
        await first.commitEvaluation(claim, goingOn(0, { resumed: record.resumed }));
        const next = await claimedNow(first);
        expect(next.record.resumed).toEqual(resumed);

        await first.commitEvaluation(next.claim, goingOn(0));
        expect((await recordIn(second)).resumed).toBeUndefined();
      }
    },
  },
  {
    name: "a pause lifted during an evaluation ends it: it knew nothing of the slots to skip",
    run: async ({ clock, first, second }) => {
      await declared(first);
      await second.pause(KEY);
      await second.resume(KEY, { catchesUp: true });
      const { claim } = await claimedNow(first);
      await second.pause(KEY);
      await clockTo(clock, 3);
      await second.resume(KEY, { catchesUp: false });

      expect((await first.reserveFire(claim, FIRE)).kind).toBe("claim-lost");
      expect(await first.commitEvaluation(claim, goingOn(1))).toBe("claim-lost");
      expect((await claimedNow(second)).record.resumed).toEqual({ at: at(3), catchesUp: false });
    },
  },
  {
    name: "a dormant schedule looks at its calendar again when a pause is lifted",
    run: async ({ clock, first }) => {
      await evaluated(first, { ...goingOn(0), nextFireAt: undefined, nextSlotAt: undefined });
      await first.pause(KEY);
      await clockTo(clock, 3);

      await first.resume(KEY, { catchesUp: false });

      expect((await claimedNow(first)).record).toMatchObject({ nextFireAt: at(3) });
    },
  },
  {
    name: "a disabled schedule's pause is lifted, and it has no slots to skip or to catch up with",
    run: async ({ first }) => {
      await declared(first, { isEnabled: false });
      await first.pause(KEY);

      expect(await first.resume(KEY, { catchesUp: true })).toBe("updated");

      const record = await recordIn(first);
      expect([record.isPaused, record.resumed, record.nextFireAt]).toEqual([
        false,
        undefined,
        undefined,
      ]);
    },
  },
  {
    name: "a schedule that is not paused has nothing to lift, one that is not there is unknown",
    run: async ({ first }) => {
      const none = { ...KEY, schedule: "no-schedule" };
      await declared(first);

      expect(await first.resume(KEY, { catchesUp: true })).toBe("not-paused");
      expect((await recordIn(first)).resumed).toBeUndefined();
      expect(await first.pause(none)).toBe("unknown");
      expect(await first.resume(none, { catchesUp: true })).toBe("unknown");
    },
  },
  {
    name: "a pause or a resume that names another tenant than the schedule's is unknown, and changes nothing",
    run: async ({ first, second }) => {
      await declared(first);

      expect(await second.pause(KEY, "a holiday", "t-2")).toBe("unknown");
      expect(await recordIn(first)).toMatchObject({ isPaused: false });

      await first.pause(KEY, "a holiday", "t-1");
      expect(await recordIn(first)).toMatchObject(HOLIDAY);

      expect(await second.resume(KEY, { catchesUp: true, expectedTenantId: "t-2" })).toBe(
        "unknown",
      );
      expect(await recordIn(first)).toMatchObject(HOLIDAY);

      // moved to an erased tenant: still unknown to the old tenant, never "erased"
      await declared(first, { tenantId: "t-2" });
      await first.eraseData({
        scope: { kind: ErasureKind.Tenant, tenantId: "t-2" },
        keys: () => Promise.resolve({ roots: [], threads: [] }),
      });
      expect(await second.pause(KEY, "again", "t-1")).toBe("unknown");
      expect(await second.resume(KEY, { catchesUp: true, expectedTenantId: "t-1" })).toBe(
        "unknown",
      );
      expect(await second.pause(KEY, "again", "t-2")).toBe("erased");
      expect(await second.resume(KEY, { catchesUp: true, expectedTenantId: "t-2" })).toBe("erased");
    },
  },
];

export const schedulePauseCases = (): readonly ContractCase<ScheduleRepository>[] => PAUSE_CASES;
