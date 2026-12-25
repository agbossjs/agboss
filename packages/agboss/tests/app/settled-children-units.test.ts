/**
 * #1850 — a tree that ends settles the children in the queue. That a child's worker was lost is told once, by the
 * next take of its lease: the take writes it down, so whoever took it gives the lease back at once, and the end still knows.
 */
import { keepUnknownEffects } from "../../src/flow/runtime/compensation/unknown-effects.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call-status.js";
import { NO_LOSS } from "../../src/testing/contracts/lease-taker.js";
import { describe, expect, it, vi } from "vitest";
import { executionLeasesOf } from "../../src/app/execution-leases.js";
import { takeChildLease } from "../../src/app/remote/child-take.js";
import { settledChildren } from "../../src/app/remote/settled-children.js";
import { type QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { CostSource } from "../../src/finops/usage.js";
import { minutes, seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const APPLICATION = applicationContextOf({
  ...{ name: "shop", version: "1", instanceId: "instance-1" },
  ...{ startedAt: new Date(0), profiles: ["test"] },
});

const ROW: QueuedChildExecution = {
  tenantId: "acme",
  executionId: "child-1",
  rootExecutionId: "root-1",
  parentExecutionId: "root-1",
  rootWorkflow: "root-workflow",
  workflow: "paying-workflow",
  depth: 2,
  status: ExecutionRecordStatus.Queued,
  run: "{}",
  queuedAt: new Date(0),
};

async function setup() {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const queue = new InMemoryChildExecutionQueueRepository(clock, APPLICATION, database);
  const repository = new InMemoryExecutionLeaseRepository(
    storeClockOf(clock),
    APPLICATION,
    database,
  );
  const leases = executionLeasesOf(repository, clock, NO_LOSS);
  await queue.saveIfAbsent(ROW);
  const trees = new InMemoryExecutionTreeRepository(database);
  const log = { warn: vi.fn() };
  const parts = {
    ...{ queue, leases, clock, timeout: minutes(1), serde: {}, trees, log },
    // no build here can read the child: what it had under way is named by its workflow
    registry: { depsOf: () => undefined },
  };
  const settled = () =>
    settledChildren(parts as never, { tree: TREE, signal: new AbortController().signal });
  const settledWith = (status: OutboundCallStatus) => {
    const calls = { findByTenantIdAndIdempotencyKey: () => Promise.resolve({ status }) };
    const call = { tree: TREE, signal: new AbortController().signal };
    return settledChildren({ ...parts, calls } as never, call);
  };
  const claim = async (): Promise<QueuedChildExecution> => {
    const row = await queue.claimFirstByStatusQueuedOrderByDepthDesc();
    if (row === undefined) throw new Error("nothing to claim");
    return row;
  };
  /** A worker takes the child and is lost: its lease runs out. */
  const lostWorker = async (): Promise<QueuedChildExecution> => {
    const row = await claim();
    await repository.acquire("acme", "child-1", minutes(1));
    await clock.advance(minutes(2));
    return row;
  };
  const take = (row: QueuedChildExecution, isReclaim: boolean) =>
    takeChildLease(parts as never, row, isReclaim);
  const backInQueue = (row: QueuedChildExecution) =>
    queue.saveIfAbsent({ ...row, status: ExecutionRecordStatus.Queued });
  const rowNow = () => queue.findByTenantIdAndExecutionId("acme", "child-1");
  return {
    backInQueue,
    claim,
    clock,
    log,
    lostWorker,
    queue,
    rowNow,
    settled,
    settledWith,
    take,
    trees,
  };
}

const UNKNOWN = [{ name: "paying-workflow", executionId: "child-1" }];

describe("#1850: a queued child of a tree that ends", () => {
  it("never run: withdrawn, nothing unknown", async () => {
    const { rowNow, settled } = await setup();
    expect(await settled()).toEqual([]);
    expect(await rowNow()).toBeUndefined();
  });

  it("back in the queue after its worker was lost: what it had under way is kept", async () => {
    const { backInQueue, lostWorker, rowNow, settled } = await setup();
    await backInQueue(await lostWorker());
    expect(await settled()).toEqual(UNKNOWN);
    expect(await rowNow()).toBeUndefined();
  });

  it("taken after the loss and given back unused: free at once, and the loss is still found", async () => {
    const { backInQueue, clock, lostWorker, settled, take } = await setup();
    const row = await lostWorker();
    const since = clock.now();
    const lease = await take(row, true);
    await lease?.release();
    const next = await take(row, true);
    expect(next).toBeDefined();
    await next?.release();
    await backInQueue(row);
    expect(await settled()).toEqual(UNKNOWN);
    expect(clock.now()).toEqual(since);
  });

  it("taken after the loss as the row moved on: no lease, and the loss is still found at once", async () => {
    const { backInQueue, clock, lostWorker, queue, settled, take } = await setup();
    const row = await lostWorker();
    const since = clock.now();
    const looks = [row, undefined];
    const find = vi.spyOn(queue, "findByTenantIdAndExecutionId");
    find.mockImplementation(() => Promise.resolve(looks.shift()));
    expect(await take(row, true)).toBeUndefined();
    find.mockRestore();
    await backInQueue(row);
    expect(await settled()).toEqual(UNKNOWN);
    expect(clock.now()).toEqual(since);
  });

  it("a loss that cannot be written down gives no lease and says so: the next take is told again", async () => {
    const { backInQueue, clock, log, lostWorker, settled, take, trees } = await setup();
    const row = await lostWorker();
    const save = vi.spyOn(trees, "saveIfAbsentInTree").mockRejectedValue(new Error("no store"));
    expect(await take(row, true)).toBeUndefined();
    save.mockRestore();
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      "child-queue.failed",
      expect.stringContaining("child-1 was lost"),
      { executionId: "child-1", tenantId: "acme" },
    );
    await clock.advance(minutes(2));
    await (await take(row, true))?.release();
    await backInQueue(row);
    expect(await settled()).toEqual(UNKNOWN);
  });

  it("given back by a worker that stopped in good order, as at a pause: free at once, nothing unknown", async () => {
    const { backInQueue, claim, clock, settled, take } = await setup();
    const row = await claim();
    const since = clock.now();
    await (await take(row, false))?.release();
    const next = await take(row, false);
    expect(next).toBeDefined();
    expect(clock.now()).toEqual(since);
    await next?.release();
    await backInQueue(row);
    expect(await settled()).toEqual([]);
  });

  it("ended without an answer after a loss: what the lost worker had under way is named all the same", async () => {
    const { lostWorker, queue, settled, take } = await setup();
    const row = await lostWorker();
    const lease = await take(row, true);
    await queue.completeByTenantIdAndExecutionId("acme", "child-1", {
      status: ExecutionRecordStatus.Failed,
      failure: "{}",
    });
    await lease?.release({ isRetired: true });
    expect(await settled()).toEqual(UNKNOWN);
  });

  it("#1843: a call listed as unknown and settled since holds nothing, one still pending does", async () => {
    const { settledWith, trees } = await setup();
    const effect = { name: "charge", callId: "call-1", executionId: "root-1" };
    await keepUnknownEffects({ trees, tree: TREE }, "root-1", [effect]);
    expect(await settledWith(OutboundCallStatus.Pending)).toEqual([effect]);
    expect(await settledWith(OutboundCallStatus.Completed)).toEqual([]);
  });
});

describe("#1872 Option A: non-undoable remote children wait bounded by one lease, never hold", () => {
  const nonUndoableParts = async () => {
    const clock = new VirtualClock();
    const database = new InMemoryDatabase();
    const queue = new InMemoryChildExecutionQueueRepository(clock, APPLICATION, database);
    const repository = new InMemoryExecutionLeaseRepository(
      storeClockOf(clock),
      APPLICATION,
      database,
    );
    const leases = executionLeasesOf(repository, clock, NO_LOSS);
    await queue.saveIfAbsent({ ...ROW, workflow: "plain-workflow" });
    const trees = new InMemoryExecutionTreeRepository(database);
    const log = { warn: vi.fn() };
    const plainDeps = { graph: { nodes: new Map() } };
    const parts = {
      ...{ queue, leases, clock, timeout: minutes(1), serde: {}, trees, log },
      registry: { depsOf: () => plainDeps },
    };
    const claimAndHold = async () => {
      const claimed = await queue.claimFirstByStatusQueuedOrderByDepthDesc();
      if (claimed === undefined) throw new Error("nothing to claim");
      await repository.acquire("acme", "child-1", minutes(1));
      return claimed;
    };
    return { parts, clock, queue, repository, trees, log, claimAndHold };
  };

  it("a running non-undoable child past the bound yields one child-still-running:<workflow> unknown-cost entry and logs the child id, with no hold", async () => {
    const { parts, clock, claimAndHold, log } = await nonUndoableParts();
    await claimAndHold();
    const unknownSpend: unknown[] = [];
    const deadline = clock.now().getTime() + seconds(5);

    const waiting = settledChildren(parts as never, {
      tree: TREE,
      signal: new AbortController().signal,
      isEvery: true,
      spendDeadlineAt: deadline,
      onStillRunning: (records) => {
        unknownSpend.push(...records);
      },
    });
    await clock.advance(seconds(5));
    const held = await waiting;

    expect(held).toEqual([]);
    expect(unknownSpend).toMatchObject([
      {
        caller: "child-still-running:plain-workflow",
        costSource: CostSource.Unknown,
        costUsd: 0,
      },
    ]);
    expect(log.warn).toHaveBeenCalledWith(
      "compensation.child-still-running",
      expect.stringContaining("child-1"),
      expect.objectContaining({ executionId: "child-1" }),
    );
  });

  it("a sweep (isLook) never waits and never throws for a running non-undoable child", async () => {
    const { parts, clock, claimAndHold, log } = await nonUndoableParts();
    await claimAndHold();
    const before = clock.now().getTime();
    const unknownSpend: unknown[] = [];

    const held = await settledChildren(parts as never, {
      tree: TREE,
      signal: new AbortController().signal,
      isEvery: true,
      isLook: true,
      spendDeadlineAt: before + seconds(30),
      onStillRunning: (records) => {
        unknownSpend.push(...records);
      },
    });

    expect(clock.now().getTime()).toBe(before);
    expect(held).toEqual([]);
    expect(unknownSpend).toMatchObject([{ caller: "child-still-running:plain-workflow" }]);
    expect(log.warn).toHaveBeenCalledWith(
      "compensation.child-still-running",
      expect.stringContaining("child-1"),
      expect.objectContaining({ executionId: "child-1" }),
    );
  });

  it("a lost non-undoable child is closed without keeping unknown effects (never holds)", async () => {
    const { parts, clock, claimAndHold } = await nonUndoableParts();
    await claimAndHold();
    await clock.advance(minutes(2));

    const held = await settledChildren(parts as never, {
      tree: TREE,
      signal: new AbortController().signal,
      isEvery: true,
      spendDeadlineAt: clock.now().getTime() + seconds(30),
    });

    expect(held).toEqual([]);
  });
});
