import { expect } from "vitest";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import type { ContractCase } from "./define.js";
import {
  APPLICATION,
  at,
  claimedNow,
  clockTo,
  declared,
  definitionOf,
  dueAt,
  goingOn,
  MINUTELY,
  recordIn,
} from "./schedule-data.js";

const HOURLY = { cadence: "every 3600000 ms" };

/** Since when a schedule has its slots (#1615): the store's time of the change, which parts them from those of the cadence before. */
const SINCE_CASES: readonly ContractCase<ScheduleRepository>[] = [
  {
    name: "the row says since when it has its slots, by the store's clock: a change of them moves it, nothing else does",
    run: async ({ clock, first, second }) => {
      // the declaring instance's clock is ahead: it names a slot further on
      await declared(first, dueAt(5));
      expect((await recordIn(second)).cadenceSince).toEqual(at(0));
      await clockTo(clock, 5);
      await declared(second, dueAt(5));
      const { claim } = await claimedNow(first);
      await first.commitEvaluation(claim, goingOn(6, { lastSlotAt: at(5) }));
      expect((await recordIn(second)).cadenceSince).toEqual(at(0));

      await declared(first, { ...HOURLY, ...dueAt(60) });
      expect((await recordIn(second)).cadenceSince).toEqual(at(5));
    },
  },
  {
    name: "a slot that waits for its calendar over a change is kept over the next one too, with those since the first change",
    run: async ({ clock, first, second }) => {
      await declared(first, { ...HOURLY, ...dueAt(60) });
      await clockTo(clock, 2);
      await declared(first, dueAt(2));
      const { claim } = await claimedNow(first);
      const waits = { nextFireAt: at(30), nextSlotAt: at(1) };
      await first.commitEvaluation(claim, { ...goingOn(0), ...waits });
      await clockTo(clock, 4);

      const { dropped } = await second.declare(APPLICATION, [
        definitionOf({ ...HOURLY, ...dueAt(60) }),
      ]);

      expect(dropped).toEqual([]);
      expect(await recordIn(first)).toMatchObject({
        passedSlotAt: at(1),
        passedRest: { until: at(4), cadence: MINUTELY, since: at(2) },
        cadenceSince: at(4),
      });
    },
  },
];

export const scheduleSinceCases = (): readonly ContractCase<ScheduleRepository>[] => SINCE_CASES;
