/**
 * #1615 AC2: a slot is reserved, and the tree of its execution is erased before anyone settled it. Nothing runs under that id any
 * more, and every store refuses each write for it, the cancel mark's among them: the slot is told as erased, once, and the
 * schedule goes on. With the real roots of an application, in memory and on SQLite.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ScheduleMisfirePolicy } from "../../src/index.js";
import { definedOf } from "../../src/infrastructure/clock.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { FileRepository } from "../../src/infrastructure/file.repository.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { ScheduleRepository } from "../../src/infrastructure/schedule.repository.js";
import { TreeGone } from "../../src/infrastructure/tree-gone.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { minutes, seconds } from "../../src/units/index.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { FiledWorkflow, filedSchedule } from "./fixtures/filed-slot.workflow.js";
import {
  pass,
  ranSlots,
  resetRuns,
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

const WORKER = { storage: "listed" as const, instances: [{ role: ExecutionRole.Worker }] };
const slot = (time: string): string => `2026-01-05T${time}:00.000Z`;

/** The slot of 09:05 is reserved and its root never queued; then its thread is erased. */
async function erasedWhileReserved(app: TestApp, clock: VirtualClock): Promise<void> {
  await app.ready();
  const enqueue = vi.spyOn(app.resolve(RootExecutionQueueRepository), "enqueue");
  enqueue.mockRejectedValueOnce(new Error("the instance died here"));
  await pass(clock, minutes(5));
  const { executionId, threadId } = definedOf(
    enqueue.mock.calls[0]?.[0],
    "a root was to be queued",
  );
  expect((await rowIn(app))?.reserved?.executionId).toBe(executionId);
  const erasure = app.eraseData({ threadId });
  // an erasure that reaches a tree waits one lease (30 s) for its running work (#1689)
  await pass(clock, seconds(31));
  expect((await erasure).status).toBe("completed");
}

const rowIn = async (app: TestApp) =>
  (await app.resolve(ScheduleRepository).list("scheduled-application"))[0];

const failures = () => logged.filter(({ code }) => code === "schedule.evaluation-failed");

const toldSkips = () =>
  logged
    .filter(({ code }) => code === "schedule.slots-skipped")
    .map(({ attributes }) => attributes);

const CASES = [
  ["in time still", { misfireGrace: minutes(4) }],
  ["too late", { misfireGrace: seconds(10) }],
  ["never late", { misfirePolicy: ScheduleMisfirePolicy.CatchUpOne }],
] as const;

for (const on of ["memory", "sqlite"] as const)
  for (const [when, options] of CASES) {
    const plain = scheduledApplication(on, [scheduleWith(options)], [RecordingLogger]);
    const withFile = scheduledApplication(
      ...([on, [filedSchedule(options)], [RecordingLogger, InMemoryFileRepository]] as const),
      ...([TEST_BUDGETS, [FiledWorkflow]] as const),
    );
    describe(`#1615: a reserved slot whose tree was erased (${on}), ${when}`, () => {
      for (const [what, application] of [
        ["its input is plain", plain],
        ["its input has a file for the store", withFile],
      ] as const)
        testWith(application, WORKER)(
          `is told as erased once, and the next slot fires: ${what}`,
          async ({ app, clock }) => {
            await erasedWhileReserved(app, clock);
            const failedBefore = failures();

            await pass(clock, minutes(6));

            expect(failures()).toEqual(failedBefore);
            expect(toldSkips()).toEqual([{ schedule: "five-schedule", erased: 1 }]);
            expect(ranSlots()).toEqual([slot("09:10")]);
            const row = await rowIn(app);
            expect(row?.reserved).toBeUndefined();
            expect(row?.nextFireAt).toEqual(new Date(slot("09:15")));
          },
        );
    });
  }

const filed = (options: Parameters<typeof filedSchedule>[0]) =>
  scheduledApplication(
    ...(["memory", [filedSchedule(options)], [RecordingLogger, InMemoryFileRepository]] as const),
    ...([TEST_BUDGETS, [FiledWorkflow]] as const),
  );

describe("#1615: what is no erasure of the reserved tree", () => {
  testWith(filed({ misfireGrace: minutes(4) }), WORKER)(
    "a file store that fails once: the slot fires under its reserved id with the next claim",
    async ({ app, clock }) => {
      await app.ready();
      const queue = vi.spyOn(app.resolve(RootExecutionQueueRepository), "enqueue");
      queue.mockRejectedValueOnce(new Error("the instance died here"));
      await pass(clock, minutes(5));
      const save = vi.spyOn(app.resolve(FileRepository), "save");
      save.mockRejectedValueOnce(new Error("the store is away"));

      await pass(clock, minutes(2));

      expect(failures()).toHaveLength(2);
      expect(toldSkips()).toEqual([]);
      expect(ranSlots()).toEqual([slot("09:05")]);
      expect(queue.mock.calls.at(-1)?.[0].executionId).toBe(queue.mock.calls[0]?.[0].executionId);
    },
  );

  testWith(filed({ misfireGrace: minutes(4) }), WORKER)(
    "an erasure that meets an id nobody reserved: the slot fires under another one",
    async ({ app, clock }) => {
      await app.ready();
      const queue = vi.spyOn(app.resolve(RootExecutionQueueRepository), "enqueue");
      const gone = vi.spyOn(app.resolve(ExecutionLeaseRepository), "treeGoneOf");
      gone.mockResolvedValueOnce(TreeGone.Erased);

      await pass(clock, minutes(5));
      expect(failures()).toHaveLength(1);
      expect(queue).not.toHaveBeenCalled();
      expect((await rowIn(app))?.reserved).toBeUndefined();
      await pass(clock, minutes(1));

      expect(toldSkips()).toEqual([]);
      expect(ranSlots()).toEqual([slot("09:05")]);
    },
  );

  testWith(
    scheduledApplication(
      "memory",
      [scheduleWith({ misfireGrace: seconds(10) })],
      [RecordingLogger],
    ),
    WORKER,
  )(
    "a lease store that fails once under the cancel mark: the reservation stays until the mark is written",
    async ({ app, clock }) => {
      await app.ready();
      const queue = vi.spyOn(app.resolve(RootExecutionQueueRepository), "enqueue");
      queue.mockRejectedValueOnce(new Error("the instance died here"));
      await pass(clock, minutes(5));
      const mark = vi.spyOn(app.resolve(ExecutionLeaseRepository), "requestCancel");
      mark.mockRejectedValueOnce(new Error("the store is away"));

      await pass(clock, seconds(40));
      expect(mark).toHaveBeenCalledTimes(1);
      expect((await rowIn(app))?.reserved?.isGivenUp).toBe(true);
      await pass(clock, minutes(1));

      expect(mark).toHaveBeenCalledTimes(2);
      expect((await rowIn(app))?.reserved).toBeUndefined();
      expect(toldSkips()).toEqual([{ schedule: "five-schedule", dropped: 1 }]);
    },
  );
});
