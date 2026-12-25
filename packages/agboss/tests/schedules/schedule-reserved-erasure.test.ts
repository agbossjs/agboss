/**
 * #1615 AC2: a slot is reserved, and the tree of its execution is erased before anyone settled it. Nothing runs under that id any
 * more, and every store refuses each write for it, the cancel mark's among them: the slot is told as erased, once, and the
 * schedule goes on. With the real roots of an application, in memory and on SQLite.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ScheduleMisfirePolicy } from "../../src/index.js";
import { definedOf } from "../../src/infrastructure/clock.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ErasureKind, isErasable } from "../../src/infrastructure/execution-erasure.js";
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
import { collectedTreesOf } from "../app/support/collected-trees.js";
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

/** Where the refusal of a tree that is gone meets the scheduler, once the slot of 09:05 is reserved. */
const REFUSED = [
  [
    "the queue, asked for the root again",
    { misfireGrace: minutes(4) },
    (app: TestApp) =>
      vi
        .spyOn(app.resolve(RootExecutionQueueRepository), "enqueue")
        .mockResolvedValueOnce({ kind: "ended" }),
  ],
  [
    "the file store, when the root is opened again",
    { misfireGrace: minutes(4) },
    (app: TestApp) =>
      vi.spyOn(app.resolve(FileRepository), "save").mockRejectedValueOnce(refusal()),
  ],
  [
    "the lease store, when the slot is given up",
    { misfireGrace: seconds(10) },
    (app: TestApp) =>
      vi
        .spyOn(app.resolve(ExecutionLeaseRepository), "requestCancel")
        .mockRejectedValueOnce(refusal()),
  ],
] as const;

/** Only the store of files needs one: its guard asks for the tree as well, before the others are reached. */
const applicationFor = (where: string, options: Parameters<typeof filedSchedule>[0]) =>
  where.startsWith("the file store")
    ? filed(options)
    : scheduledApplication("memory", [scheduleWith(options)], [RecordingLogger]);

const refusal = () => new ExecutionError.Erased({ tenantId: "default", rootExecutionId: "gone" });

describe("#1615, #1689: a reserved tree every store refuses, which was not erased", () => {
  for (const [where, options, refusing] of REFUSED) {
    const refused = async (app: TestApp, clock: VirtualClock, gone: TreeGone | undefined) => {
      await app.ready();
      const queue = vi.spyOn(app.resolve(RootExecutionQueueRepository), "enqueue");
      queue.mockRejectedValueOnce(new Error("the instance died here"));
      await pass(clock, minutes(5));
      const { executionId } = definedOf(queue.mock.calls[0]?.[0], "a root was to be queued");
      const refuses = refusing(app);
      vi.spyOn(app.resolve(ExecutionLeaseRepository), "treeGoneOf").mockResolvedValueOnce(gone);
      const dropped = vi.spyOn(app.resolve(FileRepository), "deleteByOwner");
      return {
        executionId,
        refuses,
        dropped,
        queued: () => queue.mock.calls.map(([root]) => root),
      };
    };

    for (const gone of [TreeGone.Collected, TreeGone.Collecting])
      testWith(applicationFor(where, options), WORKER)(
        `${gone}: its run is over, and the slot counts as fired (${where})`,
        async ({ app, clock }) => {
          const { executionId, refuses, dropped } = await refused(app, clock, gone);

          await pass(clock, minutes(2));

          expect(refuses).toHaveBeenCalled();
          const row = await rowIn(app);
          expect(row?.reserved).toBeUndefined();
          expect(row?.lastFiredAt).toBeDefined();
          expect(row?.activeExecutionId).toBe(executionId);
          // a collection may be called off, and the run that stays needs its files
          expect(dropped.mock.calls.map(([owner]) => owner.ownerId)).not.toContain(executionId);
          expect(toldSkips()).toEqual([]);
          expect(ranSlots()).toEqual([]);
        },
      );

    // the queue decides it in the save itself, and is never in doubt
    if (where.startsWith("the queue")) continue;
    testWith(applicationFor(where, options), WORKER)(
      `nobody knows what became of it: the reservation stays, and no other root is queued (${where})`,
      async ({ app, clock }) => {
        const { executionId, refuses, queued } = await refused(app, clock, undefined);
        const before = failures().length;

        await pass(clock, seconds(45));

        expect(refuses).toHaveBeenCalledTimes(1);
        expect(failures()).toHaveLength(before + 1);
        expect((await rowIn(app))?.reserved?.executionId).toBe(executionId);
        expect(toldSkips()).toEqual([]);
        expect(new Set(queued().map((root) => root.executionId))).toEqual(new Set([executionId]));
      },
    );
  }
});

describe("#1615: a slot that another root holds, whose tree was erased and a sweep has removed its payload", () => {
  for (const on of ["memory", "sqlite"] as const)
    for (const [when, options] of CASES.filter(([name]) => name !== "too late"))
      testWith(scheduledApplication(on, [scheduleWith(options)], [RecordingLogger]), WORKER)(
        `is told as erased once, and the next slot fires (${on}), ${when}`,
        async ({ app, clock }) => {
          await app.ready();
          const queue = app.resolve(RootExecutionQueueRepository);
          const save = queue.enqueue.bind(queue);
          const enqueue = vi.spyOn(queue, "enqueue");
          enqueue.mockRejectedValueOnce(new Error("the instance died here"));
          await pass(clock, minutes(5));
          const root = definedOf(enqueue.mock.calls[0]?.[0], "a root was to be queued");
          const holder = { ...root, executionId: "holder", threadId: "of-the-holder" };
          expect((await save(holder)).kind).toBe("enqueued");
          const { tenantId, threadId, ownerId } = holder;
          const tree = { tenantId, rootExecutionId: holder.executionId, threadId, ownerId };
          await app.resolve(ExecutionLeaseRepository).markErased(tree);
          const failedBefore = failures();

          await pass(clock, minutes(6));

          expect(failures()).toEqual(failedBefore);
          expect(toldSkips()).toEqual([{ schedule: "five-schedule", erased: 1 }]);
          expect(ranSlots()).toEqual([slot("09:10")]);
          expect((await rowIn(app))?.reserved).toBeUndefined();
        },
      );
});

describe("#1615: a slot that another root holds, whose tree is erased as the queue is asked again", () => {
  for (const on of ["memory", "sqlite"] as const)
    for (const [when, options] of CASES.filter(([name]) => name !== "too late"))
      testWith(scheduledApplication(on, [scheduleWith(options)], [RecordingLogger]), WORKER)(
        `is told as erased once, and the next slot fires (${on}), ${when}`,
        async ({ app, clock }) => {
          await app.ready();
          const queue = app.resolve(RootExecutionQueueRepository);
          const save = queue.enqueue.bind(queue);
          const enqueue = vi.spyOn(queue, "enqueue");
          enqueue.mockRejectedValueOnce(new Error("the instance died here"));
          await pass(clock, minutes(5));
          // marked in the save itself: no sweep of the erased has been there, the holder's row is as it was
          const refused: string[] = [];
          enqueue.mockImplementationOnce(async (root) => {
            const { tenantId, ownerId } = root;
            const holder = { ...root, executionId: "holder", threadId: "of-the-holder" };
            await save(holder);
            const tree = {
              tenantId,
              rootExecutionId: "holder",
              threadId: holder.threadId,
              ownerId,
            };
            await app.resolve(ExecutionLeaseRepository).markErased(tree);
            const outcome = await save(root);
            refused.push(outcome.kind);
            return outcome;
          });
          const failedBefore = failures();

          await pass(clock, minutes(6));

          expect(refused).toEqual(["erased"]);
          expect(failures()).toEqual(failedBefore);
          expect(toldSkips()).toEqual([{ schedule: "five-schedule", erased: 1 }]);
          expect(ranSlots()).toEqual([slot("09:10")]);
          expect((await rowIn(app))?.reserved).toBeUndefined();
        },
      );
});

describe("#1615, #1689: a reserved root queued as its slot is given up, whose tree is erased at once", () => {
  for (const on of ["memory", "sqlite"] as const)
    for (const moment of ["before its row is read", "while it is withdrawn"] as const)
      testWith(
        scheduledApplication(on, [scheduleWith({ misfireGrace: seconds(10) })], [RecordingLogger]),
        WORKER,
      )(
        `is told as erased once, not as fired, and its files go (${on}), ${moment}`,
        async ({ app, clock }) => {
          await app.ready();
          const queue = app.resolve(RootExecutionQueueRepository);
          const leases = app.resolve(ExecutionLeaseRepository);
          const save = queue.enqueue.bind(queue);
          const find = queue.findByTenantIdAndExecutionId.bind(queue);
          const mark = leases.requestCancel.bind(leases);
          const enqueue = vi.spyOn(queue, "enqueue");
          enqueue.mockRejectedValueOnce(new Error("the instance died here"));
          await pass(clock, minutes(5));
          const root = definedOf(enqueue.mock.calls[0]?.[0], "a root was to be queued");
          const { tenantId, executionId, threadId, ownerId } = root;
          const left: unknown[] = [];
          const erases = async () => {
            await leases.markErased({ tenantId, rootExecutionId: executionId, threadId, ownerId });
            if (isErasable(queue))
              await queue.eraseData({
                scope: { kind: ErasureKind.Thread, tenantId, threadId },
                keys: () => Promise.resolve({ roots: [executionId], threads: [threadId] }),
              });
            left.push(await find(tenantId, executionId));
          };
          vi.spyOn(leases, "requestCancel").mockImplementationOnce(async (...args) => {
            // queued since the caller looked for it
            expect((await save({ ...root, enqueueUntil: undefined })).kind).toBe("enqueued");
            const isMarked = await mark(...args);
            if (moment === "before its row is read") await erases();
            else
              vi.spyOn(queue, "findByTenantIdAndExecutionId").mockImplementationOnce(
                async (...asked) => {
                  const row = await find(...asked);
                  await erases();
                  return row;
                },
              );
            return isMarked;
          });
          const dropped = vi.spyOn(app.resolve(FileRepository), "deleteByOwner");
          const failedBefore = failures();

          await pass(clock, minutes(6));

          expect(failures()).toEqual(failedBefore);
          expect(left).toEqual([expect.objectContaining({ erased: true })]);
          expect(toldSkips()).toEqual([{ schedule: "five-schedule", erased: 1 }]);
          expect(dropped.mock.calls).toContainEqual([{ tenantId, ownerId: executionId }]);
          expect(ranSlots()).toEqual([slot("09:10")]);
          expect((await rowIn(app))?.reserved).toBeUndefined();
        },
      );
});

/** What a sweep has done by the time the slot is looked at again. */
const LEFT = [
  [
    "its lease was removed",
    (app: TestApp) =>
      app
        .resolve(ExecutionLeaseRepository)
        .deleteEndedTreeMetadataBefore(new Date("2999-01-01"), 10, () => Promise.resolve(true)),
  ],
  ["its tree was collected", collectedTreesOf],
] as const;

describe("#1615, #1689: a reserved slot whose root was queued, ran and is over, and whose answer was lost", () => {
  for (const on of ["memory", "sqlite"] as const)
    for (const [left, sweep] of LEFT)
      testWith(
        scheduledApplication(on, [scheduleWith({ misfireGrace: minutes(4) })], [RecordingLogger]),
        WORKER,
      )(
        `counts as fired under its own id, and nothing runs again (${on}), ${left}`,
        async ({ app, clock }) => {
          await app.ready();
          const queue = vi.spyOn(app.resolve(RootExecutionQueueRepository), "enqueue");
          const leases = app.resolve(ExecutionLeaseRepository);
          const dropped = vi.spyOn(app.resolve(FileRepository), "deleteByOwner");
          queue.mockImplementationOnce(async ({ executionId }) => {
            // the row landed and a worker ran it: neither its row nor its lease is kept
            const lease = await leases.acquire("default", executionId, seconds(30));
            await leases.release(definedOf(lease, "the lease is free"));
            await sweep(app);
            throw new Error("the answer was lost");
          });
          await pass(clock, minutes(5));
          const { executionId } = definedOf(queue.mock.calls[0]?.[0], "a root was to be queued");
          expect((await rowIn(app))?.reserved?.executionId).toBe(executionId);

          await pass(clock, minutes(2));

          expect(new Set(queue.mock.calls.map(([root]) => root.executionId))).toEqual(
            new Set([executionId]),
          );
          await expect(queue.mock.results.at(-1)?.value).resolves.toEqual({ kind: "ended" });
          const row = await rowIn(app);
          expect(row?.reserved).toBeUndefined();
          expect(row?.activeExecutionId).toBe(executionId);
          expect(row?.lastFiredAt).toBeDefined();
          expect(ranSlots()).toEqual([]);
          expect(toldSkips()).toEqual([]);
          expect(dropped.mock.calls.map(([owner]) => owner.ownerId)).not.toContain(executionId);
        },
      );
});
