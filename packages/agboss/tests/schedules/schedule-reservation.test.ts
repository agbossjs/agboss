/**
 * #1615 AC2: a slot that was reserved by an instance that then stalled, died or stopped. In time it is finished under the id it
 * was reserved with; too late, its execution is cancelled before the slot is given up, so that the stalled instance's late
 * enqueue starts nothing — however long it stalled. In memory and on SQLite.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { Schedule, ScheduleOverlapPolicy, type ScheduleTick } from "../../src/index.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { ScheduleRepository } from "../../src/infrastructure/schedule.repository.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import { days, minutes, seconds } from "../../src/units/index.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import {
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
afterEach(() => {
  vi.restoreAllMocks();
});

const WORKERS = { instances: [{ role: ExecutionRole.Worker }, { role: ExecutionRole.Worker }] };
const APPLICATION = "scheduled-application";
const slot = (time: string): string => `2026-01-05T${time}:00.000Z`;

const rowIn = async (app: TestApp | undefined) =>
  (await app?.resolve(ScheduleRepository).list(APPLICATION))?.[0];

/** Holds the first enqueue the store is asked for until `release`: the instance that asked for it is frozen there. */
function frozenEnqueue(app: TestApp) {
  const queue = app.resolve(RootExecutionQueueRepository);
  const real = queue.enqueue.bind(queue);
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const frozen = { id: "", answer: undefined as Promise<unknown> | undefined };
  vi.spyOn(queue, "enqueue").mockImplementation((root) => {
    if (frozen.id !== "") return real(root);
    frozen.id = root.executionId;
    const answer = gate.then(() => real(root));
    frozen.answer = answer;
    return answer;
  });
  return { frozen, release };
}

const pair = (apps: readonly TestApp[]): readonly [TestApp, TestApp] => {
  const [first, second] = apps;
  if (first === undefined || second === undefined) throw new Error("the test runs two instances");
  return [first, second];
};

for (const on of ["memory", "sqlite"] as const)
  describe(`#1615: a reserved slot (${on})`, () => {
    const options = { every: minutes(30), overlapPolicy: ScheduleOverlapPolicy.Skip };
    const patient = scheduledApplication(
      on,
      [scheduleWith({ ...options, misfireGrace: minutes(15) })],
      [RecordingLogger],
    );
    const strict = scheduledApplication(
      on,
      [scheduleWith({ ...options, misfireGrace: seconds(20) })],
      [RecordingLogger],
    );

    testWith(patient, WORKERS)(
      "in time it is finished by another instance under the same id, and the stalled one adds no second run",
      async ({ apps, clock }) => {
        const [first, second] = pair(apps);
        await first.ready();
        const { frozen, release } = frozenEnqueue(first);
        await pass(clock, minutes(30) + seconds(5));
        expect((await rowIn(first))?.reserved?.executionId).toBe(frozen.id);

        await second.ready();
        await pass(clock, minutes(1));

        expect(runs.began.map(({ executionId }) => executionId)).toEqual([frozen.id]);
        expect((await rowIn(first))?.reserved).toBeUndefined();
        release();
        await frozen.answer;
        await pass(clock, minutes(2));
        expect(ranSlots()).toEqual([slot("09:30")]);
      },
    );

    testWith(strict, WORKERS)(
      "too late it is given up, its execution cancelled first: the late enqueue starts nothing, months later too",
      async ({ apps, clock }) => {
        const [first, second] = pair(apps);
        await first.ready();
        const { frozen, release } = frozenEnqueue(first);
        await pass(clock, minutes(30) + seconds(5));
        await second.ready();
        const marks = vi.spyOn(second.resolve(ExecutionLeaseRepository), "requestCancel");
        const commits = vi.spyOn(second.resolve(ScheduleRepository), "commitEvaluation");

        await pass(clock, minutes(1));

        expect(logged.filter(({ level }) => level === "error")).toEqual([]);
        const given = commits.mock.calls.findIndex(([, { givenUp }]) => givenUp !== undefined);
        expect(commits.mock.calls[given]?.[1].givenUp?.executionId).toBe(frozen.id);
        const orderOf = (spy: typeof marks | typeof commits, call: number): number =>
          spy.mock.invocationCallOrder[call] ?? 0;
        expect(orderOf(marks, 0)).toBeGreaterThan(0);
        expect(orderOf(marks, 0)).toBeLessThan(orderOf(commits, given));
        expect(logged.filter(({ code }) => code === "schedule.reservation-given-up")).toHaveLength(
          1,
        );
        expect(ranSlots()).toEqual([]);

        // every sweep of the stores has run many times over the cancelled tree
        for (let day = 0; day < 120; day += 1) await clock.advance(days(1));
        await pass(clock, minutes(1));
        const before = runs.began.length;
        release();
        await frozen.answer;
        await pass(clock, minutes(2));

        expect(runs.began.slice(before).map(({ executionId }) => executionId)).not.toContain(
          frozen.id,
        );
        expect(runs.began.map(({ executionId }) => executionId)).not.toContain(frozen.id);
        const record = await second
          .resolve(ExecutionRecordRepository)
          .findByTenantIdAndRunId("default", frozen.id);
        expect(record?.status).toBe("cancelled");
      },
    );

    testWith(patient, WORKERS)(
      "an instance that stops after the reservation queues its root first",
      async ({ apps, clock }) => {
        const [first, second] = pair(apps);
        await first.ready();
        const { frozen, release } = frozenEnqueue(first);
        await pass(clock, minutes(30) + seconds(5));

        const closing = first.close();
        await pass(clock, seconds(5));
        release();
        await closing;

        expect((await rowIn(second))?.reserved).toBeUndefined();
        await second.ready();
        await pass(clock, minutes(1));
        expect(runs.began.map(({ executionId }) => executionId)).toEqual([frozen.id]);
      },
    );
  });

const asked: { ticks: ScheduleTick[]; hangs: boolean } = { ticks: [], hangs: true };

describe("#1615: an instance that stops before the reservation", () => {
  @Schedule(EVERY_FIVE)
  class HangingSchedule {
    buildInput(tick: ScheduleTick) {
      asked.ticks.push(tick);
      const input = {
        ...{ scheduleName: tick.scheduleName, timeZone: tick.timeZone },
        scheduledFor: tick.scheduledFor.toISOString(),
        firedAt: tick.firedAt.toISOString(),
      };
      return asked.hangs ? new Promise<never>(() => undefined) : Promise.resolve(input as never);
    }
  }

  testWith(scheduledApplication("memory", [HangingSchedule], [RecordingLogger]), WORKERS)(
    "gives its claim back at once: another fires the slot with its next look",
    async ({ apps, clock }) => {
      asked.ticks = [];
      asked.hangs = true;
      const [first, second] = pair(apps);
      await first.ready();
      await pass(clock, minutes(5));
      expect(asked.ticks).toHaveLength(1);

      asked.hangs = false;
      await first.close();
      await second.ready();
      await pass(clock, seconds(5));

      expect(ranSlots()).toEqual([slot("09:05")]);
      expect(logged.filter(({ code }) => code === "schedule.evaluation-failed")).toEqual([]);
    },
  );
});
