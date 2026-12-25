import { expect, vi, type TestAPI } from "vitest";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { type WorkflowFixtures } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { SearchStart, seen } from "./fixtures/run-input.workflow.js";
import { ROOT_WORKER_INSTANCES } from "./root-worker.cases.js";

/**
 * #1614 AC4: `app.cancel` and `app.stop` of a root that waits in the durable queue. The row is withdrawn atomically and the
 * queued record ends `cancelled` / `stopped` at once, with no worker; a row a worker already claimed is left the mark the worker
 * ends it by. Run on the in-memory stores and on SQLite, on an Ingress instance (which holds no lease).
 */

type Fixtures = Pick<WorkflowFixtures, "apps" | "clock">;

const INPUT = { text: "find", limit: 3 };

const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 8000, interval: 25 });

const instancesOf = ({ apps }: Pick<Fixtures, "apps">) => {
  const [ingress, worker] = apps;
  if (ingress === undefined || worker === undefined) throw new Error("the cases run two instances");
  return { ingress, worker };
};

type Instance = ReturnType<typeof instancesOf>["ingress"];

const statusOf = async (instance: Instance, tenantId: string, executionId: string) =>
  (await instance.resolve(ExecutionRecordRepository).findByTenantIdAndRunId(tenantId, executionId))
    ?.status;

export { ROOT_WORKER_INSTANCES as CANCEL_INSTANCES };

/** `makeTest` is asked once per case: a SQLite variant gives each case a database of its own. */
export function enqueueCancelCases(makeTest: () => TestAPI<WorkflowFixtures>): void {
  makeTest()(
    "AC4: app.cancel on a queued root withdraws its row and ends its record cancelled, with no worker",
    async ({ apps }) => {
      const { ingress } = instancesOf({ apps });
      await ingress.ready();
      const root = await ingress.enqueue(SearchStart, INPUT as never);

      expect(await ingress.cancel(root.threadId)).toEqual({
        cancelled: true,
        isUndoPending: false,
      });

      const queue = ingress.resolve(RootExecutionQueueRepository);
      expect(await queue.findByTenantIdAndExecutionId("default", root.executionId)).toBeUndefined();
      expect(await statusOf(ingress, "default", root.executionId)).toBe("cancelled");
      const history = await ingress
        .resolve(ExecutionRecordRepository)
        .statusHistory("default", root.threadId);
      expect(history.map((one) => one.toStatus)).toEqual(["queued", "cancelled"]);
      expect(await queue.countByStatus()).toMatchObject({ queued: 0, running: 0 });
      // asked again: nothing left to cancel
      expect(await ingress.cancel(root.threadId)).toEqual({
        cancelled: false,
        isUndoPending: false,
      });
    },
  );

  makeTest()(
    "AC4: a worker that starts after the cancel of a queued root runs nothing",
    async ({ apps, clock }) => {
      const { ingress, worker } = instancesOf({ apps });
      await ingress.ready();
      const root = await ingress.enqueue(SearchStart, INPUT as never);
      await ingress.cancel(root.threadId);

      await worker.ready();
      await clock.advance(seconds(31));
      await clock.advance(seconds(31));

      expect(seen.actions).toHaveLength(0);
      expect(await statusOf(worker, "default", root.executionId)).toBe("cancelled");
      expect(
        await worker.resolve(ExecutionRecordRepository).lastTurns("default", root.threadId, 10),
      ).toHaveLength(1);
    },
  );

  makeTest()("AC4: app.stop on a queued root ends its record stopped", async ({ apps }) => {
    const { ingress } = instancesOf({ apps });
    await ingress.ready();
    const root = await ingress.enqueue(SearchStart, INPUT as never);

    expect(await ingress.stop(root.threadId)).toEqual({ state: "stopped" });

    expect(
      await ingress
        .resolve(RootExecutionQueueRepository)
        .findByTenantIdAndExecutionId("default", root.executionId),
    ).toBeUndefined();
    expect(await statusOf(ingress, "default", root.executionId)).toBe("stopped");
  });

  makeTest()(
    "AC4: an ingress frozen between the row and the record: the cancel writes the cancelled record, its late write never regresses it",
    async ({ apps, clock }) => {
      const { ingress, worker } = instancesOf({ apps });
      await ingress.ready();
      const records = ingress.resolve(ExecutionRecordRepository);
      const append = records.appendIfRunAbsent.bind(records);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let frozen = false;
      vi.spyOn(records, "appendIfRunAbsent").mockImplementationOnce(async (turn, context) => {
        frozen = true;
        await gate;
        return append(turn, context);
      });
      const enqueued = ingress.enqueue(SearchStart, INPUT as never, { threadId: "t-early" });
      await poll(() => frozen).toBe(true);
      const row = (await ingress.resolve(RootExecutionQueueRepository).countByStatus()).queued;
      expect(row).toBe(1);

      expect(await ingress.cancel("t-early")).toEqual({ cancelled: true, isUndoPending: false });
      release();
      await expect(enqueued).resolves.toMatchObject({ status: "queued" });

      const [turn] = await records.lastTurns("default", "t-early", 10);
      expect(turn?.status).toBe("cancelled");
      await worker.ready();
      await clock.advance(seconds(31));
      expect(seen.actions).toHaveLength(0);
      expect(await records.lastTurns("default", "t-early", 10)).toHaveLength(1);
    },
  );

  makeTest()(
    "AC4: a row a worker claimed but did not begin gets the cancel mark and ends cancelled with no step",
    async ({ apps, clock }) => {
      const { ingress, worker } = instancesOf({ apps });
      await ingress.ready();
      const root = await ingress.enqueue(SearchStart, INPUT as never);
      // a claimer that died right after the claim
      const queue = ingress.resolve(RootExecutionQueueRepository);
      expect(await queue.claimNextQueued()).toMatchObject({ executionId: root.executionId });

      expect(await ingress.cancel(root.threadId)).toEqual({ cancelled: true, isUndoPending: true });
      expect(await queue.findByTenantIdAndExecutionId("default", root.executionId)).toMatchObject({
        status: "running",
      });
      expect(
        await ingress
          .resolve(ExecutionLeaseRepository)
          .isCancelRequested({ tenantId: "default", rootExecutionId: root.executionId }),
      ).toBe(true);

      await worker.ready();
      await clock.advance(seconds(31));
      await clock.advance(seconds(31));
      await clock.advance(seconds(31));

      await poll(() => statusOf(worker, "default", root.executionId)).toBe("cancelled");
      expect(seen.actions).toHaveLength(0);
      await poll(
        async () => (await queue.findByTenantIdAndExecutionId("default", root.executionId))?.status,
      ).toBe("cancelled");
    },
  );

  makeTest()(
    "AC4: cancel vs worker claim, the cancel first: the claim finds nothing and no step runs",
    async ({ apps }) => {
      const { ingress, worker } = instancesOf({ apps });
      await ingress.ready();
      await worker.ready();
      const queue = worker.resolve(RootExecutionQueueRepository);
      const claim = queue.claimNextQueued.bind(queue);
      const claims: unknown[] = [];
      vi.spyOn(queue, "claimNextQueued").mockImplementation(async (...args) => {
        await cancelled;
        const row = await claim(...args);
        claims.push(row);
        return row;
      });
      let release: () => void = () => undefined;
      const cancelled = new Promise<void>((resolve) => {
        release = resolve;
      });

      // the worker's claim waits at the gate while the root is queued and cancelled
      const root = await ingress.enqueue(SearchStart, INPUT as never);
      expect(await ingress.cancel(root.threadId)).toEqual({
        cancelled: true,
        isUndoPending: false,
      });
      release();

      await poll(() => claims.length).toBeGreaterThan(0);
      expect(claims.every((row) => row === undefined)).toBe(true);
      expect(seen.actions).toHaveLength(0);
      expect(await statusOf(worker, "default", root.executionId)).toBe("cancelled");
    },
  );

  makeTest()(
    "AC4: cancel vs worker claim, the claim first: the worker ends the root cancelled before its first step",
    async ({ apps }) => {
      const { ingress, worker } = instancesOf({ apps });
      await ingress.ready();
      const root = await ingress.enqueue(SearchStart, INPUT as never);
      // the record write of whoever comes next — the worker's, the ingress being done — waits at the gate
      const records = ingress.resolve(ExecutionRecordRepository);
      const prototype = Object.getPrototypeOf(records) as ExecutionRecordRepository;
      const append = Reflect.get(prototype, "appendIfRunAbsent");
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reached = false;
      vi.spyOn(prototype, "appendIfRunAbsent").mockImplementation(async function (
        this: ExecutionRecordRepository,
        ...args
      ) {
        reached = true;
        await gate;
        return append.apply(this, args);
      });
      await worker.ready();
      // the worker holds the claim, its own record write not done yet: the cancel finds no queued row to withdraw
      await poll(() => reached).toBe(true);

      expect(await ingress.cancel(root.threadId)).toEqual({ cancelled: true, isUndoPending: true });
      release();

      await poll(() => statusOf(worker, "default", root.executionId)).toBe("cancelled");
      expect(seen.actions).toHaveLength(0);
      expect(seen.events.filter((event) => event.startsWith("model-start"))).toHaveLength(0);
    },
  );
}
