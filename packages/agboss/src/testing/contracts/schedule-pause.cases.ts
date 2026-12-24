import { expect } from "vitest";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import type { ContractCase } from "./define.js";
import { APPLICATION, at, claimAt, claimedAt, declared, KEY, recordIn } from "./schedule-data.js";

/** An operator's pause of a schedule and what lifting it leaves (#1615). */
const PAUSE_CASES: readonly ContractCase<ScheduleRepository>[] = [
  {
    name: "a paused schedule is not due; paused while it was evaluated, it reserves nothing and stays paused",
    run: async ({ first, second }) => {
      await declared(first);
      const { claim } = await claimedAt(first, at(0));

      const paused = await second.pause(KEY, "a holiday");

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
    },
  },
  {
    name: "a lifted pause names its instant and whether to catch up, until the next evaluation has read it",
    run: async ({ first, second }) => {
      for (const catchesUp of [false, true]) {
        await declared(first);
        await first.pause(KEY, "a holiday");

        expect(await second.resume(KEY, { at: at(5), catchesUp })).toBe("updated");

        const resumed = await recordIn(first);
        expect(resumed).toMatchObject({ isPaused: false, resumed: { at: at(5), catchesUp } });
        expect(resumed.pauseReason).toBeUndefined();
        expect(await first.countDue(APPLICATION, at(5))).toBe(1);
        const evaluated = {
          nextFireAt: at(0),
          activeExecutionId: undefined,
          bufferedSlotAt: undefined,
        };
        const { claim, record } = await claimedAt(first, at(5));
        expect(record.resumed).toEqual({ at: at(5), catchesUp });
        // an evaluation that only settled a reserved fire leaves it to the next one
        await first.commitEvaluation(claim, { ...evaluated, resumed: record.resumed });
        const next = await claimedAt(first, at(5));
        expect(next.record.resumed).toEqual({ at: at(5), catchesUp });

        await first.commitEvaluation(next.claim, evaluated);
        expect((await recordIn(second)).resumed).toBeUndefined();
      }
    },
  },
  {
    name: "a pause lifted during an evaluation ends it: it knew nothing of the slots to skip",
    run: async ({ first, second }) => {
      await declared(first);
      const { claim } = await claimedAt(first, at(0));
      await second.pause(KEY);
      await second.resume(KEY, { at: at(3), catchesUp: false });

      const reserved = await first.reserveFire(claim, { slotAt: at(0), executionId: "e-1" });
      const committed = await first.commitEvaluation(claim, {
        nextFireAt: at(1),
        activeExecutionId: undefined,
        bufferedSlotAt: undefined,
      });

      expect([reserved.kind, committed]).toEqual(["claim-lost", "claim-lost"]);
      expect((await claimedAt(second, at(3))).record.resumed).toEqual({
        at: at(3),
        catchesUp: false,
      });
    },
  },
  {
    name: "a fire reserved before the pause is still there when it is lifted",
    run: async ({ first }) => {
      await declared(first);
      const { claim } = await claimedAt(first, at(0));
      await first.reserveFire(claim, { slotAt: at(0), executionId: "e-1" });
      await first.pause(KEY);
      await first.resume(KEY, { at: at(5), catchesUp: false });

      expect((await claimedAt(first, at(5))).record.reserved).toEqual({
        slotAt: at(0),
        executionId: "e-1",
      });
    },
  },
  {
    name: "a schedule that is not paused has nothing to lift, one that is not there is unknown",
    run: async ({ first }) => {
      const none = { ...KEY, schedule: "no-schedule" };
      await declared(first);

      expect(await first.resume(KEY, { at: at(5), catchesUp: true })).toBe("not-paused");
      expect((await recordIn(first)).resumed).toBeUndefined();
      expect(await first.pause(none)).toBe("unknown");
      expect(await first.resume(none, { at: at(5), catchesUp: true })).toBe("unknown");
    },
  },
];

export const schedulePauseCases = (): readonly ContractCase<ScheduleRepository>[] => PAUSE_CASES;
