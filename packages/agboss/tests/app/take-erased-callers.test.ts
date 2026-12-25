/**
 * What the callers of a refused take make of it once the tree is erased: `app.resume`, `app.unpause` and `app.cancel` reject
 * with `ExecutionError.Erased` and log no fault, and a worker that claimed a child before the mark puts nothing back.
 */
import { NO_LOSS } from "../../src/testing/contracts/lease-taker.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { executionLeasesOf } from "../../src/app/execution-leases.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { startTargetWorker } from "../../src/app/remote/child-target-worker.js";
import { startChildWorkers, type ChildWorkerParts } from "../../src/app/remote/child-workers.js";
import { ChildPlacement } from "../../src/flow/child-placement.js";
import { ExecutionError, Logger, LogLevel } from "../../src/index.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import {
  ExecutionLeaseRepository,
  InMemoryExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { callTool, testWith } from "../../src/testing/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { answerOf, execute } from "../helpers/flow.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { applicationOn } from "../infrastructure/contracts/store-kinds.js";
import { settle } from "./fixtures/fence-takeover.js";
import {
  Charge,
  Clerk,
  KeptCheckoutApplication,
  Probe,
  resetSeen,
  seen,
  Start,
} from "./fixtures/run-context.workflow.js";

type Leases = Pick<ExecutionLeaseRepository, "acquire" | "treeGoneOf" | "markErased">;

/** The tree is erased once somebody asks for its lease: after all they read before, and before the store answers. */
function erasedAtTake(store: Leases, rootExecutionId: string, tenantId: string): void {
  const [acquire, treeGoneOf] = [store.acquire.bind(store), store.treeGoneOf.bind(store)];
  let marked: Promise<unknown> | undefined;
  vi.spyOn(store, "acquire").mockImplementation(async (...take) => {
    marked ??= store.markErased({
      tenantId,
      rootExecutionId,
      ownerId: undefined,
      threadId: undefined,
    });
    await marked;
    return acquire(...take);
  });
  vi.spyOn(store, "treeGoneOf").mockImplementation(async (execution) => {
    await marked;
    return treeGoneOf(execution);
  });
}

const test = testWith(KeptCheckoutApplication);

beforeEach(resetSeen);

describe("a call that waits for the lease of a tree erased meanwhile", () => {
  test.for(["resume", "unpause", "cancel"] as const)(
    "app.%s rejects as erased, and logs no fault",
    async (call, { app, mockModel }) => {
      mockModel(Clerk).thenReturn(
        callTool(Probe, { text: "card" }),
        callTool(Charge, { text: "10 USD" }),
      );
      const paused = await execute(app, Start, { text: "charge" });
      if (call === "unpause") await app.pause(paused.threadId, { mode: InterruptMode.Immediate });
      const written = vi.spyOn(app.resolve(Logger), "write");
      erasedAtTake(app.resolve(ExecutionLeaseRepository), paused.executionId, "default");
      const calls = {
        resume: () => app.resume(answerOf(paused, { approved: true })),
        unpause: () => app.unpause(paused.threadId),
        cancel: () => app.cancel(paused.threadId),
      };

      await expect(calls[call]()).rejects.toBeInstanceOf(ExecutionError.Erased);

      const faults = written.mock.calls.map(([entry]) => entry);
      expect(
        faults.filter(({ level }) => level === LogLevel.Error || level === LogLevel.Warn),
      ).toEqual([]);
      expect(seen.charges).toEqual([]);
    },
  );
});

/** A worker's stores over one database, its child queued, and its tree erased as the claimed child's lease is asked for. */
async function workerOf(placement?: ChildPlacement) {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const application = applicationOn("erased", "worker");
  const queue = new InMemoryChildExecutionQueueRepository(clock, application, database);
  const store = new InMemoryExecutionLeaseRepository(storeClockOf(clock), application, database);
  const root = { tenantId: "default", rootExecutionId: "root-1" };
  for (const executionId of ["root-1", "child"])
    await store.claimExecutionId({ ...root, executionId });
  await queue.saveIfAbsent(queuedChild("child", placement === undefined ? {} : { placement }));
  erasedAtTake(store, "root-1", "default");
  const log = { warn: vi.fn(), error: vi.fn() };
  const parts = asFixture<ChildWorkerParts>({
    ...{ queue, clock, log, interruption: new AbortController().signal },
    leases: executionLeasesOf(store, clock, NO_LOSS),
  });
  return { clock, queue, store, parts, log };
}

describe("a child claimed before its tree's mark", () => {
  it.each(["not yet erased from the queue", "erased from the queue"])(
    "is not put back nor claimed again: its row %s",
    async (row) => {
      const { clock, queue, store, parts } = await workerOf();
      const claim = vi.spyOn(queue, "claimFirstByStatusQueuedOrderByDepthDesc");
      const saved = vi.spyOn(queue, "saveIfAbsent");
      const putBack = vi.spyOn(queue, "requeueIfClaimed");
      if (row === "erased from the queue") {
        const mark = store.markErased.bind(store);
        vi.spyOn(store, "markErased").mockImplementation(async (tree) => {
          const isMarked = await mark(tree);
          await queue.deleteAllByTenantIdAndRootExecutionId("default", "root-1");
          return isMarked;
        });
      }

      const workers = startChildWorkers(parts);
      await settle();
      for (let sweep = 0; sweep < 3; sweep += 1) {
        await clock.advance(SWEEP_EVERY);
        await settle();
      }
      await workers.stop();

      const claimed = await Promise.all(claim.mock.results.map(({ value }) => value as unknown));
      expect(claimed.filter((child) => child !== undefined)).toHaveLength(1);
      // asked for once, by the claim itself, and refused by the store: nothing writes the row by another way
      const answers = await Promise.all(putBack.mock.results.map(({ value }) => value as unknown));
      expect(answers).toEqual([false]);
      expect(saved).not.toHaveBeenCalled();
      const left = await queue.findByTenantIdAndExecutionId("default", "child");
      expect(left?.status).toBe(
        row === "erased from the queue" ? undefined : ExecutionRecordStatus.Running,
      );
    },
  );

  it("ends an isolated worker's process, with no rejection left behind", async () => {
    const { parts, queue } = await workerOf(ChildPlacement.IsolatedWorker);
    const unheard = vi.fn();
    process.on("unhandledRejection", unheard);
    const onEnded = vi.fn();
    try {
      const worker = startTargetWorker(parts, {
        ...{ tenantId: "default", executionId: "child" },
        onEnded,
      });
      await settle();

      expect(onEnded).toHaveBeenCalledOnce();
      expect(unheard).not.toHaveBeenCalled();
      expect((await queue.findByTenantIdAndExecutionId("default", "child"))?.status).toBe(
        ExecutionRecordStatus.Running,
      );
      await worker.stop();
    } finally {
      process.off("unhandledRejection", unheard);
    }
  });
});
