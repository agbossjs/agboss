import { expect } from "vitest";
import { ErasureKind } from "../../infrastructure/execution-erasure.js";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import type { ContractCase } from "./define.js";
import {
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

/** The run an operator started by hand. */
const MANUAL = { tenantId: "t-1", executionId: "e-manual", instead: undefined } as const;

/** The run a schedule was told of from outside, for its overlap policy to wait for (#1615). */
const ACTIVE_CASES: readonly ContractCase<ScheduleRepository>[] = [
  {
    name: "a run started by hand is the active one, and nothing else of the row changes",
    run: async ({ first, second }) => {
      await declared(first);
      const before = await recordIn(first);

      expect(await second.nameActive(KEY, MANUAL)).toBe(true);

      expect(await recordIn(first)).toEqual({ ...before, activeExecutionId: "e-manual" });
    },
  },
  {
    name: "it takes the place of exactly the run the caller found over, never of another one",
    run: async ({ first, second }) => {
      await evaluated(first, goingOn(1, { activeExecutionId: "e-1" }));

      expect(await second.nameActive(KEY, MANUAL)).toBe(false);
      expect(await second.nameActive(KEY, { ...MANUAL, instead: "e-0" })).toBe(false);
      expect(await recordIn(first)).toMatchObject({ activeExecutionId: "e-1" });

      expect(await second.nameActive(KEY, { ...MANUAL, instead: "e-1" })).toBe(true);
      expect(await recordIn(first)).toMatchObject({ activeExecutionId: "e-manual" });
      // the caller's look is old by now: the run it saw is no longer the one the row names
      expect(await second.nameActive(KEY, { ...MANUAL, executionId: "e-3", instead: "e-1" })).toBe(
        false,
      );
    },
  },
  {
    name: "a row that names no run is not one that names the run the caller found over",
    run: async ({ first }) => {
      await declared(first);

      expect(await first.nameActive(KEY, { ...MANUAL, instead: "e-1" })).toBe(false);
      expect((await recordIn(first)).activeExecutionId).toBeUndefined();
    },
  },
  {
    name: "it ends the evaluation under way, which knew nothing of the run, and the schedule is due at once",
    run: async ({ first, second }) => {
      await declared(first);
      const { claim } = await claimedNow(first);

      expect(await second.nameActive(KEY, MANUAL)).toBe(true);

      expect(await first.reserveFire(claim, FIRE)).toEqual({ kind: "claim-lost" });
      expect(await first.commitEvaluation(claim, goingOn(1))).toBe("claim-lost");
      expect(await recordIn(first)).toMatchObject({ activeExecutionId: "e-manual", ...dueAt(0) });
      expect(await claimedNames(second)).toEqual([KEY.schedule]);
    },
  },
  {
    name: "a reserved fire stays, for the next claimer to settle",
    run: async ({ first, second }) => {
      await reservedIn(first);

      expect(await second.nameActive(KEY, MANUAL)).toBe(true);

      const { claim, record } = await claimedNow(second);
      expect(record).toMatchObject({ reserved: RESERVED, activeExecutionId: "e-manual" });
      const fired = { ...FIRE, firedAt: at(0) };
      expect(await second.commitEvaluation(claim, goingOn(1, { fired }))).toBe("committed");
    },
  },
  {
    name: "a reserved fire is not taken up under a claim it ended, and its slot can wait for the run and be reserved anew",
    run: async ({ clock, first, second }) => {
      await reservedIn(first);
      await clockTo(clock, 1);
      const { claim } = await claimedNow(second);

      expect(await first.nameActive(KEY, MANUAL)).toBe(true);

      expect(await second.reserveFire(claim, FIRE)).toEqual({ kind: "claim-lost" });
      const next = await claimedNow(second);
      const kept = { activeExecutionId: "e-manual", bufferedSlotAt: at(0), givenUp: FIRE };
      expect(await second.commitEvaluation(next.claim, goingOn(2, kept))).toBe("committed");
      const record = await recordIn(first);
      expect(record).toMatchObject({ activeExecutionId: "e-manual", bufferedSlotAt: at(0) });
      expect(record.reserved).toBeUndefined();
      await clockTo(clock, 2);
      const later = await claimedNow(first);
      const anew = { slotAt: at(0), executionId: "e-2" };
      expect(await first.reserveFire(later.claim, anew)).toEqual({ kind: "reserved" });
    },
  },
  {
    name: "a paused schedule stays paused, with its reason",
    run: async ({ clock, first }) => {
      await declared(first);
      await first.pause(KEY, "a holiday");

      expect(await first.nameActive(KEY, MANUAL)).toBe(true);

      expect(await recordIn(first)).toMatchObject({
        ...{ isPaused: true, pauseReason: "a holiday", activeExecutionId: "e-manual" },
      });
      await clockTo(clock, 1);
      expect(await claimedNames(first)).toEqual([]);
    },
  },
  {
    name: "of two callers that found the same run over, one names its own",
    run: async ({ first, second }) => {
      await declared(first);

      const [isFirst, isSecond] = await Promise.all([
        first.nameActive(KEY, { ...MANUAL, executionId: "e-a" }),
        second.nameActive(KEY, { ...MANUAL, executionId: "e-b" }),
      ]);

      expect(isFirst).not.toBe(isSecond);
      expect((await recordIn(first)).activeExecutionId).toBe(isFirst ? "e-a" : "e-b");
    },
  },
  {
    name: "not a schedule nobody declared, nor another tenant's, nor one of an erased tenant",
    run: async ({ first }) => {
      expect(await first.nameActive(KEY, MANUAL)).toBe(false);
      await declared(first);
      expect(await first.nameActive(KEY, { ...MANUAL, tenantId: "t-2" })).toBe(false);
      expect((await recordIn(first)).activeExecutionId).toBeUndefined();

      await first.eraseData({
        scope: { kind: ErasureKind.Tenant, tenantId: "t-1" },
        keys: () => Promise.resolve({ roots: [], threads: [] }),
      });

      expect(await first.nameActive(KEY, MANUAL)).toBe(false);
      expect((await recordIn(first)).activeExecutionId).toBeUndefined();
    },
  },
];

export const scheduleActiveCases = (): readonly ContractCase<ScheduleRepository>[] => ACTIVE_CASES;
