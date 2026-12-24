/**
 * #1615 AC1, AC2, AC4-AC6: a schedule fires. Applications of two or three instances over one set of stores, in memory and on
 * SQLite: each slot starts one execution, by the policies of the schedule, and what starts none is said in the log.
 */
import { afterEach, beforeEach, describe, expect } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import {
  Injectable,
  Schedule,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
  type ScheduleTick,
} from "../../src/index.js";
import { ScheduleRepository } from "../../src/infrastructure/schedule.repository.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { minutes, ms, seconds } from "../../src/units/index.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import {
  ended,
  EVERY_FIVE,
  pass,
  ranSlots,
  resetRuns,
  runs,
  scheduledApplication,
  scheduleWith,
} from "./fixtures/firing.application.js";

beforeEach(() => {
  resetRuns();
  resetLogged();
});
afterEach(resetRuns);

const WORKERS = {
  storage: "listed" as const,
  instances: [{ role: ExecutionRole.Worker }, { role: ExecutionRole.Worker }],
};
/** A look of the scheduler, and a sweep of the root queue: SQLite wakes no claimer of the process that queued the root. */
const A_SWEEP = ms(SWEEP_EVERY + seconds(10));
/** The slots of the morning the tests start at 09:00. */
const slot = (time: string): string => `2026-01-05T${time}:00.000Z`;

const KEY = { application: "scheduled-application", schedule: EVERY_FIVE.name };

const rowIn = async (app: TestApp | undefined) =>
  (await app?.resolve(ScheduleRepository).list(KEY.application))?.[0];

const started = (apps: readonly TestApp[]): Promise<unknown> =>
  Promise.all(apps.map((app) => app.ready()));

const saidOf = (code: string): readonly string[] =>
  logged.filter((entry) => entry.code === code).map(({ message }) => message);

for (const on of ["memory", "sqlite"] as const)
  describe(`#1615: schedules fire (${on})`, () => {
    const appWith = (...args: Parameters<typeof scheduleWith>) =>
      scheduledApplication(on, [scheduleWith(...args)], [RecordingLogger]);

    testWith(appWith(), WORKERS)(
      "each slot starts one execution, however many instances look",
      async ({ apps, clock }) => {
        await started(apps);

        await pass(clock, minutes(15) + A_SWEEP);

        expect(ranSlots()).toEqual([slot("09:05"), slot("09:10"), slot("09:15")]);
        const row = await rowIn(apps[0]);
        expect(row).toMatchObject({
          lastSlotAt: new Date(slot("09:15")),
          nextFireAt: new Date(slot("09:20")),
        });
        expect(row?.reserved).toBeUndefined();
      },
    );

    testWith(appWith({ enabled: false }), WORKERS)(
      "a disabled schedule never fires",
      async ({ apps, clock }) => {
        await started(apps);
        await pass(clock, minutes(12));
        expect(ranSlots()).toEqual([]);
      },
    );

    testWith(appWith(), {
      storage: "listed",
      instances: [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Api }],
    })("an ingress and an API instance fire nothing", async ({ apps, clock }) => {
      await started(apps);
      await pass(clock, minutes(12));
      expect(ranSlots()).toEqual([]);
      expect(await rowIn(apps[0])).toBeUndefined();
    });

    testWith(appWith(), WORKERS)(
      "overlap Skip: a slot that comes due while the last run works is dropped, and said",
      async ({ apps, clock }) => {
        runs.worksFor = minutes(7);
        await started(apps);

        await pass(clock, minutes(20) + A_SWEEP);

        expect(ranSlots()).toEqual([slot("09:05"), slot("09:15")]);
        expect(saidOf("schedule.slots-skipped")).toEqual([
          "five-schedule: slots that start nothing: 1 the previous execution was not over",
          "five-schedule: slots that start nothing: 1 the previous execution was not over",
        ]);
        await ended(clock);
      },
    );

    testWith(appWith({ overlapPolicy: ScheduleOverlapPolicy.BufferOne }), WORKERS)(
      "overlap BufferOne: the latest slot of the wait starts when the run is over",
      async ({ apps, clock }) => {
        runs.worksFor = minutes(12);
        await started(apps);

        await pass(clock, minutes(18) + A_SWEEP);

        // 09:05 works until 09:17; 09:10 and 09:15 came meanwhile
        expect(ranSlots()).toEqual([slot("09:05"), slot("09:15")]);
        const [first, second] = runs.began;
        expect((second?.from ?? 0) - (first?.to ?? 0)).toBeLessThanOrEqual(A_SWEEP);
        await ended(clock);
      },
    );

    testWith(appWith({ overlapPolicy: ScheduleOverlapPolicy.AllowParallel }), WORKERS)(
      "overlap AllowParallel: every slot starts",
      async ({ apps, clock }) => {
        runs.worksFor = minutes(12);
        await started(apps);
        await pass(clock, minutes(15) + A_SWEEP);
        expect(ranSlots()).toEqual([slot("09:05"), slot("09:10"), slot("09:15")]);
        await ended(clock);
      },
    );

    testWith(appWith(), {
      storage: "listed",
      instances: [{ role: ExecutionRole.Worker }, { role: ExecutionRole.Worker }],
    })(
      "an outage: the latest slot alone fires when a worker is back, the others are said",
      async ({ apps, clock }) => {
        const [first, second] = apps;
        await first?.ready();
        await pass(clock, minutes(5) + A_SWEEP);
        await first?.close();
        await clock.advance(minutes(60 * 24));

        await second?.ready();
        await pass(clock, A_SWEEP);

        expect(ranSlots()).toEqual([slot("09:05"), "2026-01-06T09:05:00.000Z"]);
        expect(saidOf("schedule.slots-skipped")).toEqual([
          "five-schedule: slots that start nothing: 287 too late for the misfire policy",
        ]);
      },
    );

    testWith(appWith({ every: minutes(60), misfireGrace: minutes(1) }), WORKERS)(
      "an outage past the grace fires nothing, and the next slot comes as always",
      async ({ apps, clock }) => {
        const [first, second] = apps;
        await first?.ready();
        await pass(clock, seconds(10));
        await first?.close();
        await clock.advance(minutes(62));
        await second?.ready();
        await pass(clock, minutes(30));
        expect(ranSlots()).toEqual([]);

        await pass(clock, minutes(30));

        expect(ranSlots()).toEqual([slot("11:00")]);
      },
    );

    testWith(
      appWith({
        ...{ every: minutes(60), misfireGrace: minutes(1) },
        misfirePolicy: ScheduleMisfirePolicy.CatchUpOne,
      }),
      WORKERS,
    )("CatchUpOne: the latest missed slot fires whatever its age", async ({ apps, clock }) => {
      const [first, second] = apps;
      await first?.ready();
      await pass(clock, seconds(10));
      await first?.close();
      await clock.advance(minutes(150));
      await second?.ready();
      await pass(clock, A_SWEEP);
      expect(ranSlots()).toEqual([slot("11:00")]);
    });

    testWith(appWith(), WORKERS)(
      "a pause stops it; lifted, the slots of the pause are passed over",
      async ({ apps, clock }) => {
        await started(apps);
        await pass(clock, seconds(10));
        const store = apps[0]?.resolve(ScheduleRepository);
        await store?.pause(KEY);
        await pass(clock, minutes(11));
        expect(ranSlots()).toEqual([]);

        await store?.resume(KEY, { catchesUp: false });
        await pass(clock, minutes(5));

        expect(ranSlots()).toEqual([slot("09:15")]);
        expect(saidOf("schedule.slots-skipped")).toEqual([
          "five-schedule: slots that start nothing: 2 came due during the pause",
        ]);
      },
    );
  });

/** What the input's class was asked, and how often it fails first. */
const asked = { ticks: [] as ScheduleTick[], failures: 0 };

@Injectable()
class Sales {
  latest(): string {
    return "sales";
  }
}

describe("#1615: buildInput", () => {
  @Schedule({ ...EVERY_FIVE, deps: [Sales] })
  class BuiltSchedule {
    constructor(private readonly sales: Sales) {}

    buildInput(tick: ScheduleTick) {
      asked.ticks.push(tick);
      if (asked.failures > 0) {
        asked.failures -= 1;
        throw new Error("the sales are not there yet");
      }
      return {
        scheduleName: this.sales.latest(),
        scheduledFor: tick.scheduledFor.toISOString(),
        firedAt: tick.firedAt.toISOString(),
        timeZone: tick.timeZone,
      } as never;
    }
  }

  testWith(scheduledApplication("memory", [BuiltSchedule], [Sales, RecordingLogger]), WORKERS)(
    "makes the input from the slot; a failure is tried again while the slot is in time",
    async ({ apps, clock }) => {
      asked.ticks = [];
      asked.failures = 2;
      await started(apps);

      await pass(clock, minutes(7));

      expect(runs.began.map(({ schedule }) => schedule)).toEqual(["sales"]);
      expect(ranSlots()).toEqual([slot("09:05")]);
      expect(asked.ticks).toHaveLength(3);
      expect(saidOf("schedule.evaluation-failed")).toHaveLength(2);
    },
  );
});
