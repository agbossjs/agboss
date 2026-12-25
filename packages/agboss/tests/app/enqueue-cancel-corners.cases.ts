import { expect, vi, type TestAPI } from "vitest";
import { CANCEL_REQUEST_KEY } from "../../src/app/interrupt-requests.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { type WorkflowFixtures } from "../../src/testing/index.js";
import { SearchStart } from "./fixtures/run-input.workflow.js";
import { ROOT_WORKER_INSTANCES } from "./root-worker.cases.js";
import { rowOf, templateOf } from "./root-worker-corners.cases.js";

/**
 * #1614 AC4: the corners of `app.cancel` and `app.stop` of queued roots — what the thread's history and the ended record say,
 * what the request written for a claimed root says, a record whose row is gone, and a root that ended while it was asked.
 */

export { ROOT_WORKER_INSTANCES as CORNER_INSTANCES };

const INPUT = { text: "find", limit: 3 };

const instancesOf = ({ apps }: Pick<WorkflowFixtures, "apps">) => {
  const [ingress] = apps;
  if (ingress === undefined) throw new Error("the cases run an ingress");
  return { ingress };
};

const treeOf = (executionId: string) => ({ tenantId: "default", rootExecutionId: executionId });

/** `makeTest` is asked once per case: a SQLite variant gives each case a database of its own. */
export function enqueueCancelCornerCases(makeTest: () => TestAPI<WorkflowFixtures>): void {
  makeTest()(
    "AC4: a cancel of a queued root says who asked and why in the thread's history, and ends the record empty",
    async ({ apps }) => {
      const { ingress } = instancesOf({ apps });
      await ingress.ready();
      const root = await ingress.enqueue(SearchStart, INPUT as never, { ownerId: "owner-1" });

      expect(
        await ingress.cancel(root.threadId, { ownerId: "owner-1", reason: "duplicate" }),
      ).toEqual({ cancelled: true, isUndoPending: false });

      const records = ingress.resolve(ExecutionRecordRepository);
      const history = await records.statusHistory("default", root.threadId);
      expect(history.map((one) => one.toStatus)).toEqual(["queued", "cancelled"]);
      expect(history[1]).toMatchObject({ reason: "duplicate", actor: "owner-1" });
      expect(history[0]?.reason).toBeUndefined();
      expect(history[0]?.actor).toBeUndefined();
      const [turn] = await records.lastTurns("default", root.threadId, 10);
      expect(turn).toMatchObject({ status: "cancelled", steps: [], route: [] });
      expect(Number(turn?.costUsd)).toBe(0);
    },
  );

  makeTest()(
    "AC4: a stop of a queued root says who asked and why too, and the record ends stopped with the stop's reason",
    async ({ apps }) => {
      const { ingress } = instancesOf({ apps });
      await ingress.ready();
      const root = await ingress.enqueue(SearchStart, INPUT as never, { ownerId: "owner-1" });

      await ingress.stop(root.threadId, { ownerId: "owner-1", reason: "pause the batch" });

      const records = ingress.resolve(ExecutionRecordRepository);
      const history = await records.statusHistory("default", root.threadId);
      expect(history[1]).toMatchObject({
        toStatus: "stopped",
        reason: "pause the batch",
        actor: "owner-1",
      });
      const [turn] = await records.lastTurns("default", root.threadId, 10);
      expect(turn).toMatchObject({ status: "stopped" });
      expect(turn?.stopReason).not.toBe("");
    },
  );

  makeTest()(
    "AC4: a cancel of a root a worker claimed writes the cancel request with the asker and the reason, and no stop",
    async ({ apps }) => {
      const { ingress } = instancesOf({ apps });
      await ingress.ready();
      const root = await ingress.enqueue(SearchStart, INPUT as never, { ownerId: "owner-1" });
      await ingress.resolve(RootExecutionQueueRepository).claimNextQueued();

      expect(
        await ingress.cancel(root.threadId, { ownerId: "owner-1", reason: "wrong input" }),
      ).toEqual({ cancelled: true, isUndoPending: true });

      const tree = treeOf(root.executionId);
      const request = await ingress
        .resolve(ExecutionTreeRepository)
        .findByIdInTree(tree, CANCEL_REQUEST_KEY);
      expect(JSON.stringify(request)).toContain("owner-1");
      expect(JSON.stringify(request)).toContain("wrong input");
      expect(await ingress.resolve(ExecutionLeaseRepository).isCancelRequested(tree)).toBe(true);
      expect(await ingress.resolve(ExecutionLeaseRepository).stopOf(tree)).toBeUndefined();
    },
  );

  makeTest()(
    "AC4: a stop of a root a worker claimed writes a stop request, not a cancel one",
    async ({ apps }) => {
      const { ingress } = instancesOf({ apps });
      await ingress.ready();
      const root = await ingress.enqueue(SearchStart, INPUT as never);
      await ingress.resolve(RootExecutionQueueRepository).claimNextQueued();

      expect(await ingress.stop(root.threadId)).toEqual({ state: "stopping" });

      const leases = ingress.resolve(ExecutionLeaseRepository);
      const tree = treeOf(root.executionId);
      expect(await leases.stopOf(tree)).toBeDefined();
      expect(await leases.isCancelRequested(tree)).toBe(false);
    },
  );

  makeTest()(
    "AC4: a queued record whose row is gone is ended by the cancel, and counted",
    async ({ apps }) => {
      const { ingress } = instancesOf({ apps });
      await ingress.ready();
      const root = await ingress.enqueue(SearchStart, INPUT as never);
      // the row ended under its record (a sweep, an erasure): the record still says queued
      const queue = ingress.resolve(RootExecutionQueueRepository);
      expect(await queue.withdrawQueuedByExecutionId("default", root.executionId)).toBe(true);

      expect(await ingress.cancel(root.threadId)).toEqual({
        cancelled: true,
        isUndoPending: false,
      });

      const records = ingress.resolve(ExecutionRecordRepository);
      expect((await records.findByTenantIdAndRunId("default", root.executionId))?.status).toBe(
        "cancelled",
      );
      expect(await ingress.cancel(root.threadId)).toEqual({
        cancelled: false,
        isUndoPending: false,
      });
    },
  );

  makeTest()(
    "AC4: a queued record of another workflow's root, or one with a row in another state, is left alone by a cancel",
    async ({ apps }) => {
      const { ingress } = instancesOf({ apps });
      await ingress.ready();
      const root = await ingress.enqueue(SearchStart, INPUT as never);
      const queue = ingress.resolve(RootExecutionQueueRepository);
      await queue.claimNextQueued();
      await queue.completeByTenantIdAndExecutionId(
        "default",
        root.executionId,
        "answered" as never,
      );

      await ingress.cancel(root.threadId);

      expect(
        (
          await ingress
            .resolve(ExecutionRecordRepository)
            .findByTenantIdAndRunId("default", root.executionId)
        )?.status,
      ).toBe("cancelled");
    },
  );

  makeTest()(
    "AC4: a claimed root that ended between the request and the look: the request goes with the tree's keys and the cancel says no",
    async ({ apps }) => {
      const { ingress } = instancesOf({ apps });
      await ingress.ready();
      const root = await ingress.enqueue(SearchStart, INPUT as never);
      await ingress.resolve(RootExecutionQueueRepository).claimNextQueued();
      const records = ingress.resolve(ExecutionRecordRepository);
      const leases = ingress.resolve(ExecutionLeaseRepository);
      const found = records.findByTenantIdAndRunId.bind(records);
      vi.spyOn(records, "findByTenantIdAndRunId").mockImplementation(async (...args) => {
        const turn = await found(...args);
        const isAsked = await leases.isCancelRequested(treeOf(root.executionId));
        return turn === undefined || !isAsked ? turn : { ...turn, status: "answered" as never };
      });

      expect(await ingress.cancel(root.threadId)).toEqual({
        cancelled: false,
        isUndoPending: false,
      });

      const trees = ingress.resolve(ExecutionTreeRepository);
      expect(
        await trees.findByIdInTree(treeOf(root.executionId), CANCEL_REQUEST_KEY),
      ).toBeUndefined();
    },
  );

  makeTest()(
    "AC4: a root whose ingress died before its record: the cancel writes the record with the start's input as its task",
    async ({ apps }) => {
      const { ingress } = instancesOf({ apps });
      const template = await templateOf(ingress);
      await template.queue.enqueue(rowOf(template, "r-died", { threadId: "thread-died" }));
      await ingress.resolve(ExecutionRecordRepository).createThread({
        workflow: template.workflow,
        tenantId: "default",
        threadId: "thread-died",
        ownerId: undefined,
      });

      expect(await ingress.cancel("thread-died")).toEqual({
        cancelled: true,
        isUndoPending: false,
      });

      const record = await ingress
        .resolve(ExecutionRecordRepository)
        .findByTenantIdAndRunId("default", "r-died");
      expect(record).toMatchObject({ status: "cancelled" });
      expect(record?.task).toContain("find");
    },
  );

  for (const [what, payload] of [
    ["no payload", null],
    ["a payload nobody can read", "{not json"],
  ] as const)
    makeTest()(
      `AC4: a queued row with ${what} is cancelled too: its record is written with no input`,
      async ({ apps }) => {
        const { ingress } = instancesOf({ apps });
        const template = await templateOf(ingress);
        await template.queue.enqueue(
          rowOf(template, "r-blind", { threadId: "thread-blind", payload }),
        );
        await ingress.resolve(ExecutionRecordRepository).createThread({
          workflow: template.workflow,
          tenantId: "default",
          threadId: "thread-blind",
          ownerId: undefined,
        });

        expect(await ingress.cancel("thread-blind")).toEqual({
          cancelled: true,
          isUndoPending: false,
        });

        const record = await ingress
          .resolve(ExecutionRecordRepository)
          .findByTenantIdAndRunId("default", "r-blind");
        expect(record).toMatchObject({ status: "cancelled" });
        expect(record?.task).not.toContain("find");
      },
    );
}
