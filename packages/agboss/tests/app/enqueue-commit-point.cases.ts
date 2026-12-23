import { expect, vi, type TestAPI } from "vitest";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { replyWith, type WorkflowFixtures } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { Searcher, SearchStart, seen, ShortlistDto } from "./fixtures/run-input.workflow.js";

/**
 * Review 0.1.4 B1, A4: `app.enqueue`'s commit point is the queue's row. A bookkeeping write that fails after it (the thread, the
 * `queued` record, the build stamp, the wake-up) rejects nothing — the root runs whatever happens, so a caller's natural retry
 * would queue a second root and run its effects twice; and a cancel of a row that a worker claimed and put back during the
 * thread's withdrawal still ends the root. In-memory stores and SQLite.
 */

type Fixtures = Pick<WorkflowFixtures, "apps" | "clock" | "mockModel">;

const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 8000, interval: 25 });

const INPUT = { text: "find", limit: 3 };

const instancesOf = ({ apps }: Pick<Fixtures, "apps">) => {
  const [ingress, worker] = apps;
  if (ingress === undefined || worker === undefined) throw new Error("the cases run two instances");
  return { ingress, worker };
};

/** The bookkeeping writes after the commit point, each failing once on the ingress. */
const FAILING_WRITES = ["createThread", "appendIfRunAbsent"] as const;

export function enqueueCommitPointCases(makeTest: () => TestAPI<WorkflowFixtures>): void {
  for (const write of FAILING_WRITES)
    makeTest()(
      `B1: ${write} failing after the queue's commit: app.enqueue answers the queued root, and a caller that would retry on a rejection runs it once`,
      async ({ apps, clock, mockModel }) => {
        mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
        const { ingress, worker } = instancesOf({ apps });
        await ingress.ready();
        const records = ingress.resolve(ExecutionRecordRepository);
        vi.spyOn(records, write).mockRejectedValueOnce(new Error("the store blinked"));
        // a caller with no business key retries a rejected enqueue: that retry is the second run the fix prevents
        const call = () => ingress.enqueue(SearchStart, INPUT as never, { threadId: "t-b1" });
        const first = await call().then(
          (root) => ({ root, isRejected: false }),
          async () => ({ root: await call(), isRejected: true }),
        );

        expect(first.isRejected).toBe(false);
        expect(first.root).toMatchObject({ status: "queued", deduplicated: false });
        await worker.ready();
        await clock.advance(seconds(31));
        await poll(
          async () =>
            (await records.findByTenantIdAndRunId("default", first.root.executionId))?.status,
        ).toBe("answered");
        expect(seen.actions).toHaveLength(1);
        expect(await records.lastTurns("default", "t-b1", 10)).toHaveLength(1);
        const queue = ingress.resolve(RootExecutionQueueRepository);
        expect(await queue.countByStatus()).toMatchObject({ queued: 0, running: 0 });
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
    "A4: a row claimed during the thread's withdrawal and put back since is withdrawn by the cancel, and its record ends cancelled",
    async ({ apps }) => {
      const { ingress } = instancesOf({ apps });
      await ingress.ready();
      const root = await ingress.enqueue(SearchStart, INPUT as never);
      const queue = ingress.resolve(RootExecutionQueueRepository);
      const claimed = await queue.claimNextQueued();
      expect(claimed).toMatchObject({ executionId: root.executionId, status: "running" });
      const withdraw = queue.withdrawQueuedByThread.bind(queue);
      // the claimer could not take it (a lease held, a payload it cannot open): it puts the row back right after the withdrawal
      vi.spyOn(queue, "withdrawQueuedByThread").mockImplementationOnce(async (...args) => {
        const rows = await withdraw(...args);
        await queue.requeueIfClaimed("default", root.executionId, claimed?.claimedAt ?? new Date());
        return rows;
      });

      expect(await ingress.cancel(root.threadId)).toEqual({ cancelled: true });

      expect(await queue.findByTenantIdAndExecutionId("default", root.executionId)).toBeUndefined();
      const records = ingress.resolve(ExecutionRecordRepository);
      expect((await records.findByTenantIdAndRunId("default", root.executionId))?.status).toBe(
        "cancelled",
      );
    },
  );
}
