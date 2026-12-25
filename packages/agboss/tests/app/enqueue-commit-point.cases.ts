import { expect, vi, type TestAPI } from "vitest";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { Logger } from "../../src/infrastructure/logger.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import type { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { replyWith, type WorkflowFixtures } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { collectedTreesOf } from "./support/collected-trees.js";
import { Searcher, SearchStart, seen, ShortlistDto } from "./fixtures/run-input.workflow.js";

/**
 * Review 0.1.4 B1, A4 and PR reviews F1, R1, R2: `app.enqueue`'s commit point is the queue's row. The thread is written before
 * it — a failure refuses the call with nothing queued — and what comes after it (the record, the stamp, the wake-up) never
 * refuses nor withdraws the root: the worker that claims it writes what is missing. A cancel of a row that a worker claimed and
 * put back during the thread's withdrawal still ends the root. In-memory stores and SQLite.
 */

type Fixtures = Pick<WorkflowFixtures, "apps" | "clock" | "mockModel">;

const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 8000, interval: 25 });

const INPUT = { text: "find", limit: 3 };

const instancesOf = ({ apps }: Pick<Fixtures, "apps">) => {
  const [ingress, worker] = apps;
  if (ingress === undefined || worker === undefined) throw new Error("the cases run two instances");
  return { ingress, worker };
};

/** The status of a root's row changed in the store itself, by no call of the queue. */
function writeStatus(
  queue: RootExecutionQueueRepository,
  executionId: string,
  status: ExecutionRecordStatus,
): void {
  const memory: unknown = Reflect.get(queue, "database");
  if (memory instanceof InMemoryDatabase) {
    const key = treeKeyOf("default", executionId);
    const row = memory.rootQueue.get(key);
    if (row === undefined) throw new Error("the root has no row");
    memory.rootQueue.set(key, { ...row, status });
    return;
  }
  const { database } = Reflect.get(queue, "connection") as SqliteConnection;
  const { changes } = database
    .prepare("UPDATE root_execution_queue SET status = ? WHERE execution_id = ?")
    .run(status, executionId);
  if (Number(changes) !== 1) throw new Error("the root has no row");
}

export function enqueueCommitPointCases(makeTest: () => TestAPI<WorkflowFixtures>): void {
  makeTest()(
    "B1, F1: the thread is written before the commit: its failure refuses the call with nothing queued, so a caller's retry runs it once",
    async ({ apps, clock, mockModel }) => {
      mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
      const { ingress, worker } = instancesOf({ apps });
      await ingress.ready();
      const records = ingress.resolve(ExecutionRecordRepository);
      const queue = ingress.resolve(RootExecutionQueueRepository);
      const saved = vi.spyOn(queue, "enqueue");
      vi.spyOn(records, "createThread").mockRejectedValueOnce(new Error("the store blinked"));
      const call = () => ingress.enqueue(SearchStart, INPUT as never, { threadId: "t-b1" });

      await expect(call()).rejects.toThrow("the store blinked");
      expect(saved).not.toHaveBeenCalled();
      // the caller retries the refused call: one root, run once
      const root = await call();
      expect(root).toMatchObject({ status: "queued", deduplicated: false });
      await worker.ready();
      await clock.advance(seconds(31));
      await poll(
        async () => (await records.findByTenantIdAndRunId("default", root.executionId))?.status,
      ).toBe("answered");
      expect(seen.actions).toHaveLength(1);
      expect(await records.lastTurns("default", "t-b1", 10)).toHaveLength(1);
    },
  );

  makeTest()(
    "B1: the record failing after the commit: the root is answered, a cancel reaches it by its thread, and it never runs",
    async ({ apps, clock }) => {
      const { ingress, worker } = instancesOf({ apps });
      await ingress.ready();
      const records = ingress.resolve(ExecutionRecordRepository);
      vi.spyOn(records, "appendIfRunAbsent").mockRejectedValueOnce(new Error("the store blinked"));

      const root = await ingress.enqueue(SearchStart, INPUT as never);

      expect(root).toMatchObject({ status: "queued", deduplicated: false });
      expect(await records.findByTenantIdAndRunId("default", root.executionId)).toBeUndefined();
      expect(await ingress.cancel(root.threadId)).toEqual({
        cancelled: true,
        isUndoPending: false,
      });
      await worker.ready();
      await clock.advance(seconds(31));
      expect(seen.actions).toHaveLength(0);
      expect((await records.findByTenantIdAndRunId("default", root.executionId))?.status).toBe(
        "cancelled",
      );
    },
  );

  makeTest()(
    "F1: a thread write that fails: no root is answered that a cancel cannot reach — the refused one never runs",
    async ({ apps, clock }) => {
      const { ingress, worker } = instancesOf({ apps });
      await ingress.ready();
      const records = ingress.resolve(ExecutionRecordRepository);
      vi.spyOn(records, "createThread").mockRejectedValueOnce(new Error("the store blinked"));

      await expect(
        ingress.enqueue(SearchStart, INPUT as never, { threadId: "t-cancel" }),
      ).rejects.toThrow("the store blinked");
      await ingress.cancel("t-cancel").catch(() => undefined);

      await worker.ready();
      await clock.advance(seconds(31));
      await clock.advance(seconds(31));
      expect(seen.actions).toHaveLength(0);
      expect(await records.lastTurns("default", "t-cancel", 10)).toEqual([]);
    },
  );

  makeTest()(
    "F1: another owner enqueuing on the thread id meanwhile takes it, and the first owner is refused — never answered queued and failed silently",
    async ({ apps, clock, mockModel }) => {
      mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
      const { ingress, worker } = instancesOf({ apps });
      await ingress.ready();
      const records = ingress.resolve(ExecutionRecordRepository);
      vi.spyOn(records, "createThread").mockRejectedValueOnce(new Error("the store blinked"));
      const thread = { threadId: "t-squat" };

      await expect(
        ingress.enqueue(SearchStart, INPUT as never, { ...thread, ownerId: "owner-a" }),
      ).rejects.toThrow("the store blinked");
      const other = await ingress.enqueue(SearchStart, INPUT as never, {
        ...thread,
        ownerId: "owner-b",
      });

      await worker.ready();
      await clock.advance(seconds(31));
      await poll(
        async () => (await records.findByTenantIdAndRunId("default", other.executionId))?.status,
      ).toBe("answered");
      expect(seen.actions).toHaveLength(1);
      expect((await records.threadOwner("job-search-workflow", "default", "t-squat"))?.owner).toBe(
        "owner-b",
      );
    },
  );

  makeTest()(
    "F1: a worker that claimed the row before the failed record write is left the root: answered queued, its worker writes the record",
    async ({ apps }) => {
      const { ingress } = instancesOf({ apps });
      await ingress.ready();
      const records = ingress.resolve(ExecutionRecordRepository);
      const queue = ingress.resolve(RootExecutionQueueRepository);
      vi.spyOn(records, "appendIfRunAbsent").mockImplementationOnce(async () => {
        // a worker's claim lands between the commit and the record
        expect(await queue.claimNextQueued()).toMatchObject({ status: "running" });
        throw new Error("the store blinked");
      });

      const root = await ingress.enqueue(SearchStart, INPUT as never, { threadId: "t-claimed" });

      expect(root).toMatchObject({ status: "queued", deduplicated: false });
      expect(await queue.findByTenantIdAndExecutionId("default", root.executionId)).toMatchObject({
        status: "running",
      });
    },
  );

  makeTest()(
    "B1: the build stamp and the wake-up failing after the commit: the root is answered queued, its record written",
    async ({ apps }) => {
      const { ingress } = instancesOf({ apps });
      await ingress.ready();
      const queue = ingress.resolve(RootExecutionQueueRepository);
      // an optional member of the contract (a store with a push wake-up): one that fails
      const wake = vi.fn(() => Promise.reject(new Error("no wake-up")));
      queue.notifyWorkAvailable = wake;
      const builds = ingress.resolve(ExecutionRecordRepository).builds;
      vi.spyOn(builds, "stampExecution").mockRejectedValueOnce(new Error("no stamp"));

      const root = await ingress.enqueue(SearchStart, INPUT as never);

      expect(root).toMatchObject({ status: "queued", deduplicated: false });
      expect(wake).toHaveBeenCalledTimes(1);
      const records = ingress.resolve(ExecutionRecordRepository);
      expect((await records.findByTenantIdAndRunId("default", root.executionId))?.status).toBe(
        "queued",
      );
    },
  );

  makeTest()(
    "A4: a row claimed at the cancel's first look and put back since is withdrawn by the cancel, and its record ends cancelled",
    async ({ apps }) => {
      const { ingress } = instancesOf({ apps });
      await ingress.ready();
      const root = await ingress.enqueue(SearchStart, INPUT as never);
      const queue = ingress.resolve(RootExecutionQueueRepository);
      const claimed = await queue.claimNextQueued();
      expect(claimed).toMatchObject({ executionId: root.executionId, status: "running" });
      const look = queue.findOpenByThread.bind(queue);
      // the claimer could not take it (a lease held, a payload it cannot open): it puts the row back right after the first look
      vi.spyOn(queue, "findOpenByThread").mockImplementationOnce(async (...args) => {
        const rows = await look(...args);
        await queue.requeueIfClaimed("default", root.executionId, claimed?.claimedAt ?? new Date());
        return rows;
      });

      expect(await ingress.cancel(root.threadId)).toEqual({
        cancelled: true,
        isUndoPending: false,
      });

      expect(await queue.findByTenantIdAndExecutionId("default", root.executionId)).toBeUndefined();
      const records = ingress.resolve(ExecutionRecordRepository);
      expect((await records.findByTenantIdAndRunId("default", root.executionId))?.status).toBe(
        "cancelled",
      );
    },
  );

  makeTest()(
    "#1689: a row that waits though its tree was collected is claimed once and ends: no worker could ever run it",
    async ({ apps, clock }) => {
      const { ingress, worker } = instancesOf({ apps });
      await ingress.ready();
      const root = await ingress.enqueue(SearchStart, INPUT as never);
      const leases = ingress.resolve(ExecutionLeaseRepository);
      const lease = await leases.acquire("default", root.executionId, seconds(30));
      if (lease === undefined) throw new Error("the lease is free");
      await leases.release(lease);
      const queue = ingress.resolve(RootExecutionQueueRepository);
      // no sweep collects the tree of a row that waits, so the row is made to look over while they run
      expect(await collectedTreesOf(ingress)).toEqual([]);
      writeStatus(queue, root.executionId, ExecutionRecordStatus.Answered);
      expect(await collectedTreesOf(ingress)).toEqual([root.executionId]);
      writeStatus(queue, root.executionId, ExecutionRecordStatus.Queued);
      const claims = vi.spyOn(
        Object.getPrototypeOf(queue) as RootExecutionQueueRepository,
        "claimNextQueued",
      );

      const log = vi.spyOn(Object.getPrototypeOf(ingress.resolve(Logger)) as Logger, "write");

      await worker.ready();
      await clock.advance(seconds(31));

      await poll(
        async () => (await queue.findByTenantIdAndExecutionId("default", root.executionId))?.status,
      ).toBe("failed");
      await clock.advance(seconds(61));
      const told = log.mock.calls.filter(([{ code }]) => code === "root-queue.ended-unrun");
      expect(told).toMatchObject([
        [
          {
            executionId: root.executionId,
            message: expect.stringContaining(
              "its tree is erased, or ended and collected",
            ) as string,
          },
        ],
      ]);
      const ofRoot = claims.mock.settledResults.filter(
        ({ value }) =>
          (value as { readonly executionId?: string } | undefined)?.executionId ===
          root.executionId,
      );
      expect(ofRoot).toHaveLength(1);
      expect(seen.actions).toHaveLength(0);
    },
  );

  makeTest()(
    "#1689: the id of an enqueue refused before the queue's row is closed: the sweep collects its tree",
    async ({ apps }) => {
      const { ingress } = instancesOf({ apps });
      await ingress.ready();
      const records = ingress.resolve(ExecutionRecordRepository);
      vi.spyOn(records, "createThread").mockRejectedValueOnce(new Error("the store blinked"));

      await expect(ingress.enqueue(SearchStart, INPUT as never)).rejects.toThrow("blinked");

      expect(await collectedTreesOf(ingress)).toHaveLength(1);
    },
  );
}
