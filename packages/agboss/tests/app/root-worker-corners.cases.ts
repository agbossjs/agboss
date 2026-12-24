import { BaseCheckpointSaver, emptyCheckpoint } from "../../src/langchain-adapter/index.js";
import { expect, vi, type TestAPI } from "vitest";
import { ApplicationStoppingError } from "../../src/core/errors.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import {
  ExecutionRecordRepository,
  ExecutionRecordStatus,
} from "../../src/infrastructure/execution-record.repository.js";
import {
  RootExecutionQueueRepository,
  type QueuedRootExecution,
} from "../../src/infrastructure/root-execution-queue.repository.js";
import { runConfig } from "../../src/run/paused.js";
import { type WorkflowFixtures } from "../../src/testing/index.js";
import { seconds, usd } from "../../src/units/index.js";
import { SearchStart, seen } from "./fixtures/run-input.workflow.js";
import { ROOT_WORKER_INSTANCES } from "./root-worker.cases.js";

/**
 * #1614 AC4: the corners of the worker's run of a claimed root — a payload that is no input of its start, a thread of another
 * owner, a row with no payload, a failure and a hand-over before the first step, and the lease each path gives back.
 */

export { ROOT_WORKER_INSTANCES as WORKER_CORNER_INSTANCES };

const INPUT = { text: "find", limit: 3 };

/** A moment of real time for what a worker does after the call a case waited for: the row's end, the lease. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 200));

const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 8000, interval: 25 });

const instancesOf = ({ apps }: Pick<WorkflowFixtures, "apps">) => {
  const [ingress, worker] = apps;
  if (ingress === undefined || worker === undefined) throw new Error("the cases run two instances");
  return { ingress, worker };
};

type Instance = ReturnType<typeof instancesOf>["ingress"];

/** A root nobody will run: its names and its payload, for rows the case writes itself. */
export interface Template {
  readonly queue: RootExecutionQueueRepository;
  readonly workflow: string;
  readonly start: string;
  readonly payload: { readonly input: unknown; readonly contexts: unknown };
}

export async function templateOf(ingress: Instance): Promise<Template> {
  await ingress.ready();
  const root = await ingress.enqueue(SearchStart, INPUT as never);
  const queue = ingress.resolve(RootExecutionQueueRepository);
  const row = await queue.findByTenantIdAndExecutionId("default", root.executionId);
  if (row?.payload === null || row?.payload === undefined) throw new Error("a plain payload");
  // the template is withdrawn: only the rows the case writes are run
  await ingress.cancel(root.threadId);
  return {
    queue,
    workflow: root.workflow,
    start: root.start,
    payload: JSON.parse(row.payload) as Template["payload"],
  };
}

export const rowOf = (
  template: Template,
  executionId: string,
  over: Partial<QueuedRootExecution> & { input?: unknown } = {},
): QueuedRootExecution => {
  const { input = INPUT, ...fields } = over;
  return {
    tenantId: "default",
    executionId,
    threadId: `thread-${executionId}`,
    workflow: template.workflow,
    start: template.start,
    status: ExecutionRecordStatus.Queued,
    payload: JSON.stringify({ ...template.payload, input }),
    tenantWeight: 1,
    queuedAt: new Date("2026-01-05T09:00:00Z"),
    ...fields,
  };
};

const statusOf = async (queue: Template["queue"], executionId: string) =>
  (await queue.findByTenantIdAndExecutionId("default", executionId))?.status;

/** `makeTest` is asked once per case: a SQLite variant gives each case a database of its own. */
export function rootWorkerCornerCases(makeTest: () => TestAPI<WorkflowFixtures>): void {
  makeTest()(
    "AC4: a payload that is no input of its start ends the row failed, with no record to fail and no step run",
    async ({ apps }) => {
      const { ingress, worker } = instancesOf({ apps });
      const template = await templateOf(ingress);
      await template.queue.enqueue(
        rowOf(template, "r-bad", { input: { text: "find", limit: "many" } }),
      );

      await worker.ready();

      await poll(() => statusOf(template.queue, "r-bad")).toBe("failed");
      expect(seen.actions).toHaveLength(0);
      expect(
        await worker.resolve(ExecutionRecordRepository).findByTenantIdAndRunId("default", "r-bad"),
      ).toBeUndefined();
    },
  );

  makeTest()(
    "AC4: a payload that is no input of its start fails the root's own queued record with the reason",
    async ({ apps }) => {
      const { ingress, worker } = instancesOf({ apps });
      const template = await templateOf(ingress);
      const records = ingress.resolve(ExecutionRecordRepository);
      const valid = rowOf(template, "r-bad-record");
      await records.createThread({
        workflow: valid.workflow,
        tenantId: "default",
        threadId: valid.threadId,
        ownerId: undefined,
      });
      const { turn } = await records.appendIfRunAbsent({
        runId: "r-bad-record",
        threadId: valid.threadId,
        tenantId: "default",
        workflow: valid.workflow,
        task: "find",
        replyWith: "",
        status: "queued",
        stopReason: "",
        route: [],
        steps: [],
        costUsd: usd(0),
        promptVersion: "p",
        modelVersion: "m",
        replayOf: null,
        configVersion: "1.0.0",
        configHash: "h",
      });
      await template.queue.enqueue(
        rowOf(template, "r-bad-record", { input: { text: "find", limit: "many" } }),
      );

      await worker.ready();

      await poll(async () => (await records.byIds([turn.id]))[0]?.status).toBe("failed");
      expect((await records.byIds([turn.id]))[0]?.stopReason).not.toBe("");
      expect(seen.actions).toHaveLength(0);
    },
  );

  makeTest()(
    "AC4: a thread that is another owner's is never adopted: the root's row ends failed and nothing runs",
    async ({ apps }) => {
      const { ingress, worker } = instancesOf({ apps });
      const template = await templateOf(ingress);
      const records = ingress.resolve(ExecutionRecordRepository);
      await records.createThread({
        workflow: template.workflow,
        tenantId: "default",
        threadId: "thread-shared",
        ownerId: "owner-1",
      });
      await template.queue.enqueue(
        rowOf(template, "r-theirs", { threadId: "thread-shared", ownerId: "owner-2" }),
      );

      await worker.ready();

      await poll(() => statusOf(template.queue, "r-theirs")).toBe("failed");
      expect(seen.actions).toHaveLength(0);
      expect(await records.lastTurns("default", "thread-shared", 10)).toHaveLength(0);
    },
  );

  makeTest()(
    "AC4: a row with no payload is not run and goes back to the queue",
    async ({ apps, clock }) => {
      const { ingress, worker } = instancesOf({ apps });
      const template = await templateOf(ingress);
      await worker.ready();
      const requeue = vi.spyOn(worker.resolve(RootExecutionQueueRepository), "requeueIfClaimed");

      await template.queue.enqueue(rowOf(template, "r-empty", { payload: null }));
      await clock.advance(seconds(1));

      await poll(() => requeue.mock.calls.length).toBeGreaterThan(0);
      expect(seen.actions).toHaveLength(0);
      expect(await statusOf(template.queue, "r-empty")).toBe("queued");
    },
  );

  makeTest()(
    "AC4: a worker stopped before the root began leaves the row running and the record queued, and gives the lease back",
    async ({ apps }) => {
      const { ingress, worker } = instancesOf({ apps });
      const template = await templateOf(ingress);
      await worker.ready();
      const records = worker.resolve(ExecutionRecordRepository);
      const moved = vi
        .spyOn(records, "completeIfStatus")
        .mockRejectedValueOnce(new ApplicationStoppingError({ message: "stopping" }));

      await template.queue.enqueue(rowOf(template, "r-stopping"));

      await poll(() => moved.mock.calls.length).toBeGreaterThan(0);
      await settle();
      expect((await records.findByTenantIdAndRunId("default", "r-stopping"))?.status).toBe(
        "queued",
      );
      expect(await statusOf(template.queue, "r-stopping")).toBe("running");
      // handed over: the lease is not the worker's to give up, it expires
      expect(
        await ingress
          .resolve(ExecutionLeaseRepository)
          .acquire("default", "r-stopping", seconds(30)),
      ).toBeUndefined();
      expect(seen.actions).toHaveLength(0);
    },
  );

  makeTest()(
    "AC4: a failure before the first step fails the record, ends the row failed and gives the lease back",
    async ({ apps }) => {
      const { ingress, worker } = instancesOf({ apps });
      const template = await templateOf(ingress);
      await worker.ready();
      const records = worker.resolve(ExecutionRecordRepository);
      vi.spyOn(records, "completeIfStatus").mockImplementationOnce(() =>
        Promise.reject(new Error("the store is down")),
      );

      await template.queue.enqueue(rowOf(template, "r-down"));

      await poll(() => statusOf(template.queue, "r-down")).toBe("failed");
      expect((await records.findByTenantIdAndRunId("default", "r-down"))?.status).toBe("failed");
      expect(seen.actions).toHaveLength(0);
      expect(
        await ingress.resolve(ExecutionLeaseRepository).acquire("default", "r-down", seconds(30)),
      ).toBeDefined();
    },
  );

  makeTest()(
    "AC4: a record that another path moved first is left to it: the row is left running, the lease given back",
    async ({ apps }) => {
      const { ingress, worker } = instancesOf({ apps });
      const template = await templateOf(ingress);
      await worker.ready();
      const records = worker.resolve(ExecutionRecordRepository);
      const completed = vi.spyOn(
        worker.resolve(RootExecutionQueueRepository),
        "completeByTenantIdAndExecutionId",
      );
      const moved = vi.spyOn(records, "completeIfStatus").mockResolvedValueOnce(false);

      await template.queue.enqueue(rowOf(template, "r-moved"));

      await poll(() => moved.mock.calls.length).toBeGreaterThan(0);
      await settle();
      expect((await records.findByTenantIdAndRunId("default", "r-moved"))?.status).toBe("queued");
      await vi.waitFor(async () => {
        expect(
          await ingress
            .resolve(ExecutionLeaseRepository)
            .acquire("default", "r-moved", seconds(30)),
        ).toBeDefined();
      });
      expect(completed).not.toHaveBeenCalled();
      expect(await statusOf(template.queue, "r-moved")).toBe("running");
      expect(seen.actions).toHaveLength(0);
    },
  );

  makeTest()(
    "AC4: a record that another path ended first gives the row that end, and the lease is given back",
    async ({ apps }) => {
      const { ingress, worker } = instancesOf({ apps });
      const template = await templateOf(ingress);
      await worker.ready();
      const records = worker.resolve(ExecutionRecordRepository);
      const found = records.findByTenantIdAndRunId.bind(records);
      vi.spyOn(records, "completeIfStatus").mockResolvedValueOnce(false);
      vi.spyOn(records, "findByTenantIdAndRunId").mockImplementation(async (...args) => {
        const turn = await found(...args);
        return turn === undefined ? turn : { ...turn, status: "cancelled" };
      });

      await template.queue.enqueue(rowOf(template, "r-ended"));

      await poll(() => statusOf(template.queue, "r-ended")).toBe("cancelled");
      expect(seen.actions).toHaveLength(0);
      expect(
        await ingress.resolve(ExecutionLeaseRepository).acquire("default", "r-ended", seconds(30)),
      ).toBeDefined();
    },
  );

  makeTest()(
    "AC4: a worker moves the queued record to running as a start, with no steps and no cost yet",
    async ({ apps }) => {
      const { ingress, worker } = instancesOf({ apps });
      const root = await ingress.enqueue(SearchStart, INPUT as never);
      await ingress
        .resolve(ExecutionLeaseRepository)
        .requestCancel({ tenantId: "default", rootExecutionId: root.executionId });
      const records = ingress.resolve(ExecutionRecordRepository);
      const prototype = Object.getPrototypeOf(records) as ExecutionRecordRepository;
      const moved = vi.spyOn(prototype, "completeIfStatus");
      await worker.ready();

      await poll(
        async () => (await records.findByTenantIdAndRunId("default", root.executionId))?.status,
      ).toBe("cancelled");
      const [, from, outcome, context] = moved.mock.calls[0] ?? [];
      expect(from).toBe(ExecutionRecordStatus.Queued);
      expect(outcome).toMatchObject({ status: "running", steps: [], route: [] });
      expect(Number(outcome?.costUsd)).toBe(0);
      expect(context).toEqual({ trigger: "start" });
      moved.mockRestore();
    },
  );

  for (const [status, ended] of [
    ["running", undefined],
    ["paused", undefined],
    ["queued", undefined],
    ["answered", "answered"],
    ["failed", "failed"],
    ["stopped", "stopped"],
  ] as const)
    makeTest()(
      `AC4: a record another path moved to ${status} first: ${ended === undefined ? "the row is left running" : `the row ends ${ended}`}, and the lease is given back`,
      async ({ apps }) => {
        const { ingress, worker } = instancesOf({ apps });
        const template = await templateOf(ingress);
        await worker.ready();
        const records = worker.resolve(ExecutionRecordRepository);
        const found = records.findByTenantIdAndRunId.bind(records);
        const completed = vi.spyOn(
          worker.resolve(RootExecutionQueueRepository),
          "completeByTenantIdAndExecutionId",
        );
        // a root that began has a checkpoint: `running` with none is a root nobody began (root-start-slow-store.test.ts)
        if (status === "running")
          await worker
            .resolve(BaseCheckpointSaver)
            .put(
              runConfig("r-moved-by", "default"),
              emptyCheckpoint(),
              { source: "input", step: -1, parents: {} },
              {},
            );
        const moved = vi.spyOn(records, "completeIfStatus").mockResolvedValueOnce(false);
        vi.spyOn(records, "findByTenantIdAndRunId").mockImplementation(async (...args) => {
          const turn = await found(...args);
          return turn === undefined ? turn : { ...turn, status };
        });

        await template.queue.enqueue(rowOf(template, "r-moved-by"));

        await poll(() => moved.mock.calls.length).toBeGreaterThan(0);
        await settle();
        if (ended !== undefined)
          await poll(() => statusOf(template.queue, "r-moved-by")).toBe(ended);
        else
          await vi.waitFor(async () => {
            expect(
              await ingress
                .resolve(ExecutionLeaseRepository)
                .acquire("default", "r-moved-by", seconds(30)),
            ).toBeDefined();
          });
        await poll(() => statusOf(template.queue, "r-moved-by")).toBe(ended ?? "running");
        if (ended === undefined) expect(completed).not.toHaveBeenCalled();
        else expect(completed).toHaveBeenCalledWith("default", "r-moved-by", ended);
        expect(seen.actions).toHaveLength(0);
      },
    );

  makeTest()(
    "AC4: a record that is gone when the move failed leaves the row running",
    async ({ apps }) => {
      const { ingress, worker } = instancesOf({ apps });
      const template = await templateOf(ingress);
      await worker.ready();
      const records = worker.resolve(ExecutionRecordRepository);
      vi.spyOn(records, "completeIfStatus").mockResolvedValueOnce(false);
      const lookup = vi.spyOn(records, "findByTenantIdAndRunId").mockResolvedValue(undefined);

      await template.queue.enqueue(rowOf(template, "r-gone"));

      await poll(() => lookup.mock.calls.length).toBeGreaterThan(0);
      await vi.waitFor(async () => {
        expect(
          await ingress.resolve(ExecutionLeaseRepository).acquire("default", "r-gone", seconds(30)),
        ).toBeDefined();
      });
      expect(await statusOf(template.queue, "r-gone")).toBe("running");
    },
  );

  makeTest()(
    "AC4: a request that came through a mesh without a trusted peer runs like any other",
    async ({ apps }) => {
      const { ingress, worker } = instancesOf({ apps });
      const template = await templateOf(ingress);
      const contexts = { ...(template.payload.contexts as object), mesh: { chain: [] } };
      await ingress
        .resolve(ExecutionLeaseRepository)
        .requestCancel({ tenantId: "default", rootExecutionId: "r-mesh" });
      await template.queue.enqueue({
        ...rowOf(template, "r-mesh"),
        payload: JSON.stringify({ input: INPUT, contexts }),
      });

      await worker.ready();

      await poll(() => statusOf(template.queue, "r-mesh")).toBe("cancelled");
      expect(seen.actions).toHaveLength(0);
    },
  );

  makeTest()(
    "AC4: a thread that cannot be read is not a refusal of the root: the row is left running, not failed",
    async ({ apps, clock }) => {
      const { ingress, worker } = instancesOf({ apps });
      const template = await templateOf(ingress);
      await worker.ready();
      const records = worker.resolve(ExecutionRecordRepository);
      const owner = vi
        .spyOn(records, "threadOwner")
        .mockRejectedValue(new Error("the store is down"));

      await template.queue.enqueue(rowOf(template, "r-unreadable"));

      await poll(() => owner.mock.calls.length).toBeGreaterThan(0);
      await clock.advance(seconds(1));
      expect(await statusOf(template.queue, "r-unreadable")).toBe("running");
      expect(seen.actions).toHaveLength(0);
    },
  );
}
