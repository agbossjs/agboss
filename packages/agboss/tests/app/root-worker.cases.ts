import { expect, vi, type TestAPI } from "vitest";
import { ErasureKind, type ErasureTarget } from "../../src/infrastructure/execution-erasure.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import {
  ExecutionRecordRepository,
  ExecutionRecordStatus,
} from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { replyWith, type WorkflowFixtures } from "../../src/testing/index.js";
import { seconds, usd } from "../../src/units/index.js";
import { Searcher, SearchStart, seen, ShortlistDto } from "./fixtures/run-input.workflow.js";
import { ExecutionRole } from "../../src/app/execution-role.js";

/**
 * #1614 AC2, AC4: the worker side of the durable root queue — an Ingress instance queues a root and a Worker instance runs it
 * to its end, once, whatever happens between the queue's row and the record's move: the same cases on in-memory stores and SQLite.
 */

type Fixtures = Pick<WorkflowFixtures, "apps" | "clock" | "mockModel">;

/** A SQLite queue's watch is a poll of the file: a case waits for it in real time. */
const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 8000, interval: 25 });

const INPUT = { text: "find", limit: 3 };

/** The instances every case runs on: an ingress that queues, a worker that runs, a second worker that races it. */
export const ROOT_WORKER_INSTANCES = [
  { role: ExecutionRole.Ingress },
  { role: ExecutionRole.Worker },
  { role: ExecutionRole.Worker },
] as const;

const instancesOf = ({ apps }: Pick<Fixtures, "apps">) => {
  const [ingress, worker, other] = apps;
  if (ingress === undefined || worker === undefined || other === undefined)
    throw new Error("the cases run three instances");
  return { ingress, worker, other };
};

const queued = (ingress: ReturnType<typeof instancesOf>["ingress"]) =>
  ingress.enqueue(SearchStart, INPUT as never);

/** `makeTest` is asked once per case: a variant on SQLite gives each one an application and a database file of its own. */
export function rootWorkerCases(makeTest: () => TestAPI<WorkflowFixtures>): void {
  const answer = (mockModel: Fixtures["mockModel"]) =>
    mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));

  makeTest()(
    "AC2: a root queued on an Ingress instance is run to its end by a Worker instance, once",
    async ({ apps, clock, mockModel }) => {
      answer(mockModel);
      const { ingress, worker } = instancesOf({ apps });
      await worker.ready();

      const root = await queued(ingress);
      // a store without a push wake-up (SQLite's watch is a poll) is claimed at the worker's next look
      await clock.advance(seconds(31));

      await poll(() => seen.actions.length).toBe(1);
      const records = worker.resolve(ExecutionRecordRepository);
      await poll(
        async () => (await records.findByTenantIdAndRunId("default", root.executionId))?.status,
      ).toBe("answered");
      expect(await records.lastTurns("default", root.threadId, 10)).toHaveLength(1);
      expect(
        seen.events.filter((event) => event === `execution-start:${root.executionId}`),
      ).toHaveLength(1);
      const queue = worker.resolve(RootExecutionQueueRepository);
      await poll(
        async () => (await queue.findByTenantIdAndExecutionId("default", root.executionId))?.status,
      ).toBe("answered");
    },
  );

  makeTest()(
    "AC4: a crash between rootQueue.enqueue and the record: the worker writes the thread and the record and runs it once",
    async ({ apps, clock, mockModel }) => {
      answer(mockModel);
      const { ingress, worker } = instancesOf({ apps });
      await Promise.all([worker.ready(), ingress.ready()]);
      // the ingress dies right after the queue's commit: no thread, no record
      const queue = ingress.resolve(RootExecutionQueueRepository);
      const commit = queue.enqueue.bind(queue);
      let executionId = "";
      vi.spyOn(queue, "enqueue").mockImplementationOnce(async (row) => {
        await commit(row);
        executionId = row.executionId;
        throw new Error("the ingress died");
      });

      await expect(queued(ingress)).rejects.toThrow("the ingress died");
      await clock.advance(seconds(31));

      await poll(() => seen.actions.length).toBe(1);
      const records = worker.resolve(ExecutionRecordRepository);
      await poll(
        async () => (await records.findByTenantIdAndRunId("default", executionId))?.status,
      ).toBe("answered");
      const thread = (await records.findByTenantIdAndRunId("default", executionId))?.threadId ?? "";
      expect(await records.lastTurns("default", thread, 10)).toHaveLength(1);
    },
  );

  makeTest()(
    "AC4: two workers racing one row run it exactly once",
    async ({ apps, clock, mockModel }) => {
      answer(mockModel);
      const { ingress, worker, other } = instancesOf({ apps });
      await Promise.all([worker.ready(), other.ready()]);

      const root = await queued(ingress);
      await poll(() => seen.actions.length).toBe(1);
      await clock.advance(seconds(65));

      expect(seen.actions).toHaveLength(1);
      expect(
        seen.events.filter((event) => event === `execution-start:${root.executionId}`),
      ).toHaveLength(1);
      const records = worker.resolve(ExecutionRecordRepository);
      expect(await records.lastTurns("default", root.threadId, 10)).toHaveLength(1);
    },
  );

  makeTest()(
    "AC4: a tree lease taken by another puts the row back; it runs once the lease is free",
    async ({ apps, clock, mockModel }) => {
      answer(mockModel);
      const { ingress, worker } = instancesOf({ apps });
      const root = await queued(ingress);
      // another holder has the tree's lease when the worker claims the row
      const leases = ingress.resolve(ExecutionLeaseRepository);
      expect(await leases.acquire("default", root.executionId, seconds(30))).toBeDefined();

      await worker.ready();

      const requeued = vi.spyOn(worker.resolve(RootExecutionQueueRepository), "requeueIfClaimed");
      await clock.advance(seconds(1));
      await poll(() => requeued.mock.calls.length).toBeGreaterThan(0);
      expect(seen.actions).toHaveLength(0);
      await clock.advance(seconds(31));
      await clock.advance(seconds(31));
      await poll(() => seen.actions.length).toBe(1);
    },
  );

  makeTest()(
    "AC4: a cancel that landed before the worker started ends the root cancelled with no step run",
    async ({ apps }) => {
      const { ingress, worker } = instancesOf({ apps });
      const root = await queued(ingress);
      const leases = ingress.resolve(ExecutionLeaseRepository);
      await leases.requestCancel({ tenantId: "default", rootExecutionId: root.executionId });

      await worker.ready();

      const records = worker.resolve(ExecutionRecordRepository);
      await poll(
        async () => (await records.findByTenantIdAndRunId("default", root.executionId))?.status,
      ).toBe("cancelled");
      expect(seen.actions).toHaveLength(0);
      expect(seen.events.filter((event) => event.startsWith("model-start"))).toHaveLength(0);
      await poll(
        async () =>
          (
            await worker
              .resolve(RootExecutionQueueRepository)
              .findByTenantIdAndExecutionId("default", root.executionId)
          )?.status,
      ).toBe("cancelled");
    },
  );

  makeTest()("AC4: an erased queued row is never claimed", async ({ apps }) => {
    const { ingress, worker } = instancesOf({ apps });
    const root = await queued(ingress);
    const queue = ingress.resolve(RootExecutionQueueRepository);
    const eraseData: unknown = Reflect.get(queue, "eraseData");
    const target: ErasureTarget = {
      scope: { kind: ErasureKind.Tenant, tenantId: "default" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    };
    await (eraseData as (target: ErasureTarget) => Promise<unknown>).call(queue, target);

    await worker.ready();

    await poll(async () => (await queue.countByStatus()).running).toBe(0);
    expect(seen.actions).toHaveLength(0);
    const row = await queue.findByTenantIdAndExecutionId("default", root.executionId);
    expect(row?.status).not.toBe("running");
  });

  makeTest()(
    "AC4: a Running row older than the lease whose record never left queued is put back and run",
    async ({ apps, clock, mockModel }) => {
      answer(mockModel);
      const { ingress, worker } = instancesOf({ apps });
      const root = await queued(ingress);
      const queue = ingress.resolve(RootExecutionQueueRepository);
      // a claimer that died right after the claim
      expect(await queue.claimNextQueued()).toMatchObject({ executionId: root.executionId });
      await worker.ready();
      expect(seen.actions).toHaveLength(0);

      await clock.advance(seconds(31));
      await clock.advance(seconds(31));
      await clock.advance(seconds(31));

      await poll(() => seen.actions.length).toBe(1);
    },
  );

  for (const [recordStatus, rowStatus] of [
    ["answered", "answered"],
    ["failed", "failed"],
    ["cancelled", "cancelled"],
    ["stopped", "stopped"],
    ["paused", "paused"],
  ] as const)
    makeTest()(
      `AC4: a Running row whose record is ${recordStatus} (its worker died, the recovery sweep went on) is ended ${rowStatus}, not left Running`,
      async ({ apps, clock }) => {
        const { ingress, worker } = instancesOf({ apps });
        const root = await queued(ingress);
        const queue = ingress.resolve(RootExecutionQueueRepository);
        // a claimer that died after it began: its record has moved on without it
        expect(await queue.claimNextQueued()).toMatchObject({ executionId: root.executionId });
        const records = ingress.resolve(ExecutionRecordRepository);
        const turn = await records.findByTenantIdAndRunId("default", root.executionId);
        const outcome = {
          replyWith: "",
          status: recordStatus,
          stopReason: "",
          route: [],
          steps: [],
          costUsd: usd(0),
        };
        expect(
          await records.completeIfStatus(turn?.id ?? "", ExecutionRecordStatus.Queued, outcome),
        ).toBe(true);
        await worker.ready();

        await clock.advance(seconds(31));
        await clock.advance(seconds(31));

        await poll(
          async () =>
            (await queue.findByTenantIdAndExecutionId("default", root.executionId))?.status,
        ).toBe(rowStatus);
        expect(await queue.countByStatus()).toMatchObject({ running: 0, queued: 0 });
        expect(seen.actions).toHaveLength(0);
      },
    );

  makeTest()(
    "AC4: a Running row whose record is still running is left alone: its holder moves it",
    async ({ apps, clock }) => {
      const { ingress, worker } = instancesOf({ apps });
      const root = await queued(ingress);
      const queue = ingress.resolve(RootExecutionQueueRepository);
      expect(await queue.claimNextQueued()).toMatchObject({ executionId: root.executionId });
      const records = ingress.resolve(ExecutionRecordRepository);
      const turn = await records.findByTenantIdAndRunId("default", root.executionId);
      const running = {
        replyWith: "",
        status: "running",
        stopReason: "",
        route: [],
        steps: [],
        costUsd: usd(0),
      } as const;
      expect(
        await records.completeIfStatus(turn?.id ?? "", ExecutionRecordStatus.Queued, running),
      ).toBe(true);
      // a holder moves the tree (a crashed tree with no holder is the recovery sweep's)
      const leases = ingress.resolve(ExecutionLeaseRepository);
      expect(await leases.acquire("default", root.executionId, seconds(3600))).toBeDefined();
      await worker.ready();

      await clock.advance(seconds(31));
      await clock.advance(seconds(31));

      expect(await queue.findByTenantIdAndExecutionId("default", root.executionId)).toMatchObject({
        status: "running",
      });
    },
  );
}
