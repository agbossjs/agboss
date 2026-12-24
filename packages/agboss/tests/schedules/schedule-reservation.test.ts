/**
 * #1615 AC2: a slot that was reserved by an instance that then stalled, died or stopped. In time it is finished under the id it
 * was reserved with; too late, its execution is cancelled before the slot is given up, so that the stalled instance's late
 * enqueue starts nothing — however long it stalled. In memory and on SQLite.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { Schedule, ScheduleOverlapPolicy, type ScheduleTick } from "../../src/index.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryScheduleRepository } from "../../src/infrastructure/in-memory-schedule.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { ScheduleRepository } from "../../src/infrastructure/schedule.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteScheduleRepository } from "../../src/infrastructure/sqlite/sqlite-schedule.repository.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import { days, minutes, seconds, type Milliseconds } from "../../src/units/index.js";
import { LogLevel } from "../../src/infrastructure/logger.js";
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

const WORKERS = {
  storage: "listed" as const,
  instances: [{ role: ExecutionRole.Worker }, { role: ExecutionRole.Worker }],
};
const APPLICATION = "scheduled-application";
const slot = (time: string): string => `2026-01-05T${time}:00.000Z`;

const leaseStoreOf = {
  memory: InMemoryExecutionLeaseRepository,
  sqlite: SqliteExecutionLeaseRepository,
} as const;
const scheduleStoreOf = {
  memory: InMemoryScheduleRepository,
  sqlite: SqliteScheduleRepository,
} as const;

const rowIn = async (app: TestApp | undefined) =>
  (await app?.resolve(ScheduleRepository).list(APPLICATION))?.[0];

/** How often an instance asks the store to queue one root: again after a lost answer, then no more (`savedRow`). */
const TRIES = 2;

/** Holds both tries of the first instance that queues a root until `release`: it is frozen there. The instances share the store. */
function frozenEnqueue(app: TestApp) {
  const queue = app.resolve(RootExecutionQueueRepository);
  const real = queue.enqueue.bind(queue);
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let tries = 0;
  let isAsked = (): void => undefined;
  const asked = new Promise<void>((resolve) => {
    isAsked = resolve;
  });
  const frozen = { id: "", answer: undefined as Promise<unknown> | undefined };
  vi.spyOn(queue, "enqueue").mockImplementation((root) => {
    if ((tries += 1) > TRIES) return real(root);
    frozen.id = root.executionId;
    isAsked();
    const answer = gate.then(() => real(root));
    frozen.answer = answer;
    return answer;
  });
  return { frozen, release, asked };
}

const pair = (apps: readonly TestApp[]): readonly [TestApp, TestApp] => {
  const [first, second] = apps;
  if (first === undefined || second === undefined) throw new Error("the test runs two instances");
  return [first, second];
};

for (const on of ["memory", "sqlite"] as const)
  describe(`#1615: a reserved slot (${on})`, () => {
    const options = { every: minutes(30), overlapPolicy: ScheduleOverlapPolicy.Skip };
    /** An application of its own for each test: those of one class share its database. */
    const within = (misfireGrace: Milliseconds) =>
      scheduledApplication(on, [scheduleWith({ ...options, misfireGrace })], [RecordingLogger]);

    testWith(within(minutes(15)), WORKERS)(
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

    testWith(within(seconds(20)), WORKERS)(
      "too late it is given up, its execution cancelled first: the late enqueue starts nothing, months later too",
      async ({ apps, clock }) => {
        const [first, second] = pair(apps);
        await first.ready();
        const { frozen, release } = frozenEnqueue(first);
        await pass(clock, minutes(30) + seconds(5));
        // the second looks as soon as it is ready: its stores are watched by their class
        const marks = vi.spyOn(leaseStoreOf[on].prototype, "requestCancel");
        const commits = vi.spyOn(scheduleStoreOf[on].prototype, "commitEvaluation");
        await second.ready();

        await pass(clock, minutes(1));

        // the stalled one gave its enqueue up, and left the slot to its claim's end
        const errors = logged.filter(({ level }) => level === LogLevel.Error);
        expect(errors.map(({ code }) => code)).toEqual(["schedule.evaluation-failed"]);
        const given = commits.mock.calls.findIndex(([, { givenUp }]) => givenUp !== undefined);
        expect(commits.mock.calls[given]?.[1].givenUp?.executionId).toBe(frozen.id);
        const marked = marks.mock.invocationCallOrder[0] ?? 0;
        expect(marked).toBeGreaterThan(0);
        expect(marked).toBeLessThan(commits.mock.invocationCallOrder[given] ?? 0);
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
        // the queue refused it: it came after its claim, however long ago the cancelled tree was swept
        expect(await frozen.answer).toEqual({ kind: "late" });
        const record = await second
          .resolve(ExecutionRecordRepository)
          .findByTenantIdAndRunId("default", frozen.id);
        expect(record).toBeUndefined();
      },
    );

    testWith(within(minutes(15)), WORKERS)(
      "an instance that stops after the reservation queues its root first",
      async ({ apps, clock }) => {
        const [first, second] = pair(apps);
        await first.ready();
        const { frozen, release, asked } = frozenEnqueue(first);
        await pass(clock, minutes(30) + seconds(5));
        await asked;

        const commits = vi.spyOn(first.resolve(ScheduleRepository), "commitEvaluation");
        const closing = first.close();
        await pass(clock, seconds(5));
        release();
        await closing;

        expect(commits.mock.calls.at(-1)?.[1].fired?.executionId).toBe(frozen.id);
        await second.ready();
        expect((await rowIn(second))?.reserved).toBeUndefined();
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
