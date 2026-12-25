import { expect, vi, type TestAPI } from "vitest";
import { ExecutionObserverManager } from "../../src/core/observer-manager.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import {
  ExecutionRecordRepository,
  ExecutionRecordStatus,
} from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { ExecutionRole } from "../../src/index.js";
import { replyWith, type WorkflowFixtures } from "../../src/testing/index.js";
import { runningOutcome } from "../../src/run/execute.js";
import { seconds, usd } from "../../src/units/index.js";
import { Searcher, SearchStart, seen, ShortlistDto } from "./fixtures/run-input.workflow.js";

/**
 * #1890: `app.pause` of a root that still waits in the durable queue. No worker starts it until `app.unpause`, which queues it
 * again and answers at once; a cancel or a stop ends it as it does any queued root; and a crash between the mark and the row is finished.
 */

/** An ingress that queues, an instance that takes calls and runs no work of its own, and a worker: in the order the cases start them. */
export const PAUSED_ROOT_INSTANCES = [
  { role: ExecutionRole.Ingress },
  { role: ExecutionRole.Api },
  { role: ExecutionRole.Worker },
] as const;

/** The root of the case runs to its end: the model answers once. */
const answers = (mockModel: Fixtures["mockModel"]) =>
  mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));

type Fixtures = Pick<WorkflowFixtures, "apps" | "clock" | "mockModel">;

const { Paused, Queued, Answered } = ExecutionRecordStatus;

/** A SQLite queue's watch is a poll of the file: a case waits for it in real time. */
const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 8000, interval: 25 });

const INPUT = { text: "find", limit: 3 };

/** An ingress that queues, a worker started only when a case asks for it, and one root in the queue. */
async function oneQueued(
  { apps, clock }: Omit<Fixtures, "mockModel">,
  beforeEnqueue?: (
    worker: Fixtures["apps"][number],
    ingress: Fixtures["apps"][number],
    api: Fixtures["apps"][number],
  ) => Promise<void>,
) {
  const [ingress, api, worker] = apps;
  if (ingress === undefined || worker === undefined || api === undefined)
    throw new Error("the cases run three instances");
  await ingress.ready();
  await api.ready();
  await beforeEnqueue?.(worker, ingress, api);
  const root = await ingress.enqueue(SearchStart, INPUT as never);
  const records = ingress.resolve(ExecutionRecordRepository);
  const queue = ingress.resolve(RootExecutionQueueRepository);
  const rowOf = () => queue.findByTenantIdAndExecutionId("default", root.executionId);
  return {
    ingress,
    worker,
    api,
    root,
    queue,
    rowOf,
    recordOf: async () =>
      (await records.findByTenantIdAndRunId("default", root.executionId))?.status,
    /** The record as a worker leaves it that moved it and ran no step. */
    movedToRunning: async () => {
      const record = await records.findByTenantIdAndRunId("default", root.executionId);
      const outcome = runningOutcome([], usd(0));
      expect(await records.completeIfStatus(record?.id ?? "", Queued, outcome)).toBe(true);
    },
    demand: async () => (await ingress.readClusterDemand()).totalWakeDemand,
    historyOf: async () =>
      (await records.statusHistory("default", root.threadId)).map((one) => one.toStatus),
    /** Two sweeps and the lease's time go by for every worker that is up. */
    sweeps: async () => {
      for (let turn = 0; turn < 3; turn += 1) await clock.advance(seconds(31));
    },
    parked: async () => {
      const row = await rowOf();
      return row?.status === Paused && row.endedAt === undefined && row.claimedAt === undefined;
    },
  };
}

/**
 * The worker up, and a pause right after its last look at the marks before the record's move, so its record moves to `running`;
 * `atNextLook` runs once the look after the move has read the pause, before the worker parks the root.
 */
async function pausedAtStart(
  worker: Fixtures["apps"][number],
  ingress: Fixtures["apps"][number],
  atNextLook: (threadId: string) => Promise<void>,
): Promise<void> {
  await worker.ready();
  const leases = worker.resolve(ExecutionLeaseRepository);
  const read = leases.markedOf.bind(leases);
  const rows = ingress.resolve(RootExecutionQueueRepository);
  const threadOf = async (tree: Parameters<typeof read>[0]): Promise<string> =>
    (await rows.findByTenantIdAndExecutionId(tree.tenantId, tree.rootExecutionId))?.threadId ?? "";
  vi.spyOn(leases, "markedOf")
    // the look before the payload is opened (#1895)
    .mockImplementationOnce(read)
    .mockImplementationOnce(async (tree) => {
      const marks = await read(tree);
      await ingress.pause(await threadOf(tree));
      return marks;
    })
    .mockImplementationOnce(async (tree) => {
      const marks = await read(tree);
      expect(marks.pause).toBeDefined();
      await atNextLook(await threadOf(tree));
      return marks;
    });
}

/** `makeTest` is asked once per case: a SQLite variant gives each case a database of its own. */
export function pausedQueuedRootCases(makeTest: () => TestAPI<WorkflowFixtures>): void {
  makeTest()(
    "a paused queued root is started by no worker, and the unpause queues it again and answers at once",
    async ({ apps, clock, mockModel }) => {
      answers(mockModel);
      const at = await oneQueued({ apps, clock });

      expect(await at.ingress.pause(at.root.threadId, { reason: "wait" })).toEqual({
        state: "paused",
      });
      // a repeat answers the same
      expect(await at.ingress.pause(at.root.threadId)).toEqual({ state: "paused" });
      await at.worker.ready();
      await at.sweeps();

      expect(seen.actions).toEqual([]);
      expect(await at.parked()).toBe(true);
      expect(await at.recordOf()).toBe("queued");
      expect(await at.historyOf()).toEqual(["queued", "externally-paused"]);
      expect(await at.queue.countByStatus()).toMatchObject({ queued: 0, running: 0, parked: 1 });

      expect(await at.worker.unpause(at.root.threadId)).toEqual({
        status: "queued",
        executionId: at.root.executionId,
        threadId: at.root.threadId,
        tenantId: "default",
        queuedAt: at.root.queuedAt,
      });
      await at.sweeps();

      await poll(async () => (await at.rowOf())?.status).toBe(Answered);
      expect(seen.actions).toHaveLength(1);
    },
  );

  makeTest()(
    "a pause that died before the row was parked holds: the worker that claims the row parks it",
    async ({ apps, clock }) => {
      const at = await oneQueued({ apps, clock });
      vi.spyOn(at.queue, "parkByTenantIdAndExecutionId").mockRejectedValueOnce(
        new Error("the caller died"),
      );

      await expect(at.ingress.pause(at.root.threadId)).rejects.toThrow("the caller died");
      expect((await at.rowOf())?.status).toBe(Queued);
      await at.worker.ready();
      await at.sweeps();

      await poll(at.parked).toBe(true);
      expect(seen.actions).toEqual([]);
      expect(await at.recordOf()).toBe("queued");
    },
  );

  makeTest()(
    "an unpause that died between its two writes with no worker alive: the root asks for a worker and is still paused; a repeat starts it",
    async ({ apps, clock, mockModel }) => {
      answers(mockModel);
      const at = await oneQueued({ apps, clock });
      await at.ingress.pause(at.root.threadId);
      expect((await at.ingress.readClusterDemand()).queuedRoots).toBe(0);
      vi.spyOn(at.api.resolve(ExecutionLeaseRepository), "unpause").mockRejectedValueOnce(
        new Error("the caller died"),
      );

      await expect(at.api.unpause(at.root.threadId)).rejects.toThrow("the caller died");
      expect((await at.ingress.readClusterDemand()).queuedRoots).toBe(1);
      expect(await at.historyOf()).toEqual(["queued", "externally-paused"]);

      // the worker the demand brought finds the mark, and parks the root again
      await at.worker.ready();
      await poll(at.parked).toBe(true);
      expect(seen.actions).toEqual([]);

      expect(await at.api.unpause(at.root.threadId)).toMatchObject({ status: "queued" });
      await at.sweeps();
      await poll(async () => (await at.rowOf())?.status).toBe(Answered);
      expect(seen.actions).toHaveLength(1);
    },
  );

  makeTest()(
    "a worker that parks the root again as the unpause clears the mark: the unpause queues it once more, and the sweep if that fails",
    async ({ apps, clock, mockModel }) => {
      answers(mockModel);
      const at = await oneQueued({ apps, clock });
      const leases = at.api.resolve(ExecutionLeaseRepository);
      const lift = leases.unpause.bind(leases);
      const parkedMeanwhile = () =>
        vi.spyOn(leases, "unpause").mockImplementationOnce(async (...args) => {
          await at.queue.parkByTenantIdAndExecutionId("default", at.root.executionId);
          return lift(...args);
        });
      await at.ingress.pause(at.root.threadId);
      parkedMeanwhile();
      await at.api.unpause(at.root.threadId);
      expect((await at.rowOf())?.status).toBe(Queued);

      await at.ingress.pause(at.root.threadId);
      parkedMeanwhile();
      const queue = at.api.resolve(RootExecutionQueueRepository);
      const unpark = queue.unparkByTenantIdAndExecutionId.bind(queue);
      vi.spyOn(queue, "unparkByTenantIdAndExecutionId")
        .mockImplementationOnce(unpark)
        .mockRejectedValueOnce(new Error("the caller died"));
      await expect(at.api.unpause(at.root.threadId)).rejects.toThrow("the caller died");
      expect(await at.parked()).toBe(true);

      await at.worker.ready();
      await at.sweeps();
      await poll(async () => (await at.rowOf())?.status).toBe(Answered);
      expect(seen.actions).toHaveLength(1);
    },
  );

  makeTest()(
    "a pause that lands while a worker is starting the root parks it before its first step, its record moved or not",
    async ({ apps, clock, mockModel }) => {
      answers(mockModel);
      const states: unknown[] = [];
      const at = await oneQueued({ apps, clock }, async (worker, ingress) => {
        await worker.ready();
        const leases = worker.resolve(ExecutionLeaseRepository);
        const read = leases.markedOf.bind(leases);
        const rows = ingress.resolve(RootExecutionQueueRepository);
        // the looks before the payload is opened (#1895) and before the move find no mark; the pause lands right after them, and the
        // record moves to `running`
        vi.spyOn(leases, "markedOf")
          .mockImplementationOnce(read)
          .mockImplementationOnce(async (tree) => {
            const marks = await read(tree);
            const row = await rows.findByTenantIdAndExecutionId(
              tree.tenantId,
              tree.rootExecutionId,
            );
            states.push(await ingress.pause(row?.threadId ?? ""));
            return marks;
          });
      });
      await at.sweeps();

      await poll(at.parked).toBe(true);
      expect(states).toEqual([{ state: "pausing" }]);
      expect(seen.actions).toEqual([]);
      // nobody runs it: its record asks for no worker while the pause lasts
      expect(await at.recordOf()).toBe("queued");
      expect(await at.demand()).toBe(0);

      expect(await at.worker.unpause(at.root.threadId)).toMatchObject({ status: "queued" });
      await at.sweeps();
      await poll(async () => (await at.rowOf())?.status).toBe(Answered);
      expect(seen.actions).toHaveLength(1);
    },
  );

  makeTest()(
    "an unpause called while a worker is parking the root: it answers with the queued root, which then runs once",
    async ({ apps, clock, mockModel }) => {
      answers(mockModel);
      let unpaused: Promise<unknown> | undefined;
      const at = await oneQueued({ apps, clock }, (worker, ingress, api) =>
        pausedAtStart(worker, ingress, async (threadId) => {
          const acquire = vi.spyOn(api.resolve(ExecutionLeaseRepository), "acquire");
          unpaused = api.unpause(threadId);
          unpaused.catch(() => undefined);
          // the worker holds the tree's lease: the unpause has met it before the worker parks the root
          await expect.poll(() => acquire.mock.calls.length, { interval: 5 }).toBeGreaterThan(0);
        }),
      );
      await at.sweeps();

      expect(await unpaused).toMatchObject({
        status: "queued",
        executionId: at.root.executionId,
      });
      await at.sweeps();
      await poll(async () => (await at.rowOf())?.status).toBe(Answered);
      expect(await at.recordOf()).toBe("answered");
      expect(seen.actions).toHaveLength(1);
    },
  );

  makeTest()(
    "a store that fails as the worker puts the record of a paused root back: the root does not end, the next claim parks it",
    async ({ apps, clock, mockModel }) => {
      answers(mockModel);
      let failures = 0;
      const at = await oneQueued({ apps, clock }, (worker, ingress) =>
        pausedAtStart(worker, ingress, () => {
          const records = worker.resolve(ExecutionRecordRepository);
          const complete = records.completeUnderLease.bind(records);
          vi.spyOn(records, "completeUnderLease").mockImplementation((...args) => {
            if (failures > 0 || args[1].status !== "queued") return complete(...args);
            failures += 1;
            return Promise.reject(new Error("the store refused"));
          });
          return Promise.resolve();
        }),
      );
      await at.sweeps();

      await poll(at.parked).toBe(true);
      expect(failures).toBe(1);
      expect(await at.recordOf()).toBe("queued");
      expect(seen.actions).toEqual([]);

      await at.api.unpause(at.root.threadId);
      await at.sweeps();
      await poll(async () => (await at.rowOf())?.status).toBe(Answered);
      expect(seen.actions).toHaveLength(1);
    },
  );

  makeTest()(
    "a root whose worker died after it moved the record and before the first step: a pause and an unpause queue it again, never fail it",
    async ({ apps, clock, mockModel }) => {
      answers(mockModel);
      const at = await oneQueued({ apps, clock });
      expect((await at.queue.claimNextQueued())?.executionId).toBe(at.root.executionId);
      await at.movedToRunning();
      expect(await at.ingress.pause(at.root.threadId)).toEqual({ state: "pausing" });

      expect(await at.api.unpause(at.root.threadId)).toMatchObject({
        status: "queued",
        executionId: at.root.executionId,
      });
      expect((await at.rowOf())?.status).toBe(Queued);
      expect(await at.recordOf()).toBe("queued");

      await at.worker.ready();
      await at.sweeps();
      await poll(async () => (await at.rowOf())?.status).toBe(Answered);
      expect(seen.actions).toHaveLength(1);
    },
  );

  makeTest()(
    "a root without a record that its worker gives back as the pause reads it: paused, and its record is there",
    async ({ apps, clock }) => {
      const at = await oneQueued({ apps, clock }, (_worker, ingress) => {
        const records = ingress.resolve(ExecutionRecordRepository);
        vi.spyOn(records, "appendIfRunAbsent").mockRejectedValueOnce(
          new Error("the store blinked"),
        );
        return Promise.resolve();
      });
      expect(await at.recordOf()).toBeUndefined();
      const claimed = await at.queue.claimNextQueued();
      const find = at.queue.findOpenByThread.bind(at.queue);
      vi.spyOn(at.queue, "findOpenByThread").mockImplementationOnce(async (query) => {
        const rows = await find(query);
        const claimedAt = claimed?.claimedAt ?? new Date(0);
        expect(await at.queue.requeueIfClaimed("default", at.root.executionId, claimedAt)).toBe(
          true,
        );
        return rows;
      });

      expect(await at.ingress.pause(at.root.threadId)).toEqual({ state: "paused" });

      expect(await at.parked()).toBe(true);
      expect(await at.recordOf()).toBe("queued");
    },
  );

  makeTest()(
    "a row paused in the queue whose record a worker had moved: the sweep puts the record right, and the pool may rest",
    async ({ apps, clock, mockModel }) => {
      answers(mockModel);
      const at = await oneQueued({ apps, clock });
      await at.movedToRunning();
      expect(await at.ingress.pause(at.root.threadId)).toEqual({ state: "paused" });

      await at.worker.ready();
      await at.sweeps();
      await poll(at.recordOf).toBe("queued");
      expect(await at.parked()).toBe(true);
      expect(await at.demand()).toBe(0);

      await at.api.unpause(at.root.threadId);
      await at.sweeps();
      await poll(async () => (await at.rowOf())?.status).toBe(Answered);
      expect(seen.actions).toHaveLength(1);
    },
  );

  makeTest()(
    "a second unpause of a root that waits in the queue again: it is not paused, and not over either",
    async ({ apps, clock }) => {
      const at = await oneQueued({ apps, clock });
      await at.ingress.pause(at.root.threadId);
      await at.api.unpause(at.root.threadId);

      await expect(at.api.unpause(at.root.threadId)).rejects.toMatchObject({
        code: "pause.not-paused",
      });
      expect((await at.rowOf())?.status).toBe(Queued);
    },
  );

  makeTest()(
    "a cancel ends a paused queued root, and no unpause brings it back",
    async ({ apps, clock }) => {
      const at = await oneQueued({ apps, clock });
      await at.ingress.pause(at.root.threadId);

      expect(await at.ingress.cancel(at.root.threadId)).toEqual({
        cancelled: true,
        isUndoPending: false,
      });

      expect(await at.rowOf()).toBeUndefined();
      expect(await at.recordOf()).toBe("cancelled");
      await at.worker.ready();
      await expect(at.worker.unpause(at.root.threadId)).rejects.toMatchObject({
        code: "execution.already-terminal",
      });
      await at.sweeps();
      expect(seen.actions).toEqual([]);
    },
  );

  makeTest()(
    "a start hook that lifts the pause of its own root is refused, and waits for nobody",
    async ({ apps, clock, mockModel }) => {
      answers(mockModel);
      const refused: unknown[] = [];
      const at = await oneQueued({ apps, clock });
      vi.spyOn(ExecutionObserverManager.prototype, "onExecutionStart").mockImplementationOnce(
        async () => {
          await at.worker.pause(at.root.threadId);
          await at.worker.unpause(at.root.threadId).catch((error: unknown) => refused.push(error));
        },
      );
      await at.worker.ready();
      await at.sweeps();

      await poll(() => refused.length).toBe(1);
      expect(refused).toMatchObject([{ code: "pause.own-execution" }]);
      // the pause it asked for holds until somebody else lifts it
      expect(seen.actions).toEqual([]);
      await at.api.unpause(at.root.threadId);
      await at.sweeps();
      await poll(at.recordOf).toBe("answered");
      expect(seen.actions).toHaveLength(1);
    },
  );

  makeTest()("a stop ends a paused queued root", async ({ apps, clock }) => {
    const at = await oneQueued({ apps, clock });
    await at.ingress.pause(at.root.threadId);

    expect(await at.ingress.stop(at.root.threadId)).toEqual({ state: "stopped" });

    expect(await at.rowOf()).toBeUndefined();
    expect(await at.recordOf()).toBe("stopped");
  });
}

/** A business key needs the application's `idempotencySecret` on stores that outlive the process. */
export function parkedKeyCase(makeTest: () => TestAPI<WorkflowFixtures>): void {
  makeTest()(
    "a parked root whose record was never written: the call repeated under its key writes it, and starts nothing",
    async ({ apps }) => {
      const [ingress] = apps;
      if (ingress === undefined) throw new Error("the cases run three instances");
      await ingress.ready();
      const records = ingress.resolve(ExecutionRecordRepository);
      vi.spyOn(records, "appendIfRunAbsent").mockRejectedValueOnce(new Error("the store blinked"));
      const queued = () =>
        ingress.enqueue(SearchStart, INPUT as never, { idempotencyKey: "order-1" });
      const { executionId } = await queued();
      const recordOf = async () =>
        (await records.findByTenantIdAndRunId("default", executionId))?.status;
      const queue = ingress.resolve(RootExecutionQueueRepository);
      expect(await queue.parkByTenantIdAndExecutionId("default", executionId)).toBe(true);
      expect(await recordOf()).toBeUndefined();

      expect((await queued()).executionId).toBe(executionId);

      expect(await recordOf()).toBe("queued");
      expect((await queue.findByTenantIdAndExecutionId("default", executionId))?.status).toBe(
        Paused,
      );
    },
  );
}
