/**
 * #1850 — a tree that ends settles the children in the queue. That a child's worker was lost is told once, by the
 * next take of its lease: the take writes it down, so whoever took it gives the lease back at once, and the end still knows.
 */
import {
  keepUnknownEffects,
  markEffectsTold,
} from "../../src/flow/runtime/compensation/unknown-effects.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call-status.js";
import { NO_LOSS } from "../../src/testing/contracts/lease-taker.js";
import { describe, expect, it, vi } from "vitest";
import { executionLeasesOf } from "../../src/app/execution-leases.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import {
  cancelDeadlineOf,
  spendOnlyWaitOf,
  stillRunningRecordOf,
} from "../../src/app/remote/children-spend-wait.js";
import { closedKeyOf, overOf } from "../../src/app/remote/children-ahead.js";
import { takeChildLease } from "../../src/app/remote/child-take.js";
import * as childTake from "../../src/app/remote/child-take.js";
import * as lookPacing from "../../src/app/remote/look-pacing.js";
import { settledChildren } from "../../src/app/remote/settled-children.js";
import { CANCEL_REQUEST_KEY } from "../../src/app/interrupt-requests.js";
import { EXECUTION_LEASE } from "../../src/app/lease-fence.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { childUnwindingKeyOf } from "../../src/flow/runtime/compensation/unwinding-marks.js";
import { type QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { CostSource } from "../../src/finops/usage.js";
import { minutes, ms, seconds } from "../../src/units/index.js";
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
    const deadline = clock.now().getTime() + 500;
    const sleepSpy = vi.spyOn(clock, "sleep");
    const recordOwedEffects = vi.fn(() => Promise.resolve());

    const waiting = settledChildren({ ...parts, history: { recordOwedEffects } } as never, {
      tree: TREE,
      lease: { leaseExecutionId: "root-1", token: 1 },
      signal: new AbortController().signal,
      isEvery: true,
      spendDeadlineAt: deadline,
      onStillRunning: (records) => {
        unknownSpend.push(...records);
      },
    });
    await clock.advance(ms(500));
    const held = await waiting;

    expect(sleepSpy.mock.calls[0]?.[0]).toBe(500);
    expect(recordOwedEffects).toHaveBeenCalledExactlyOnceWith(
      "acme",
      "root-1",
      expect.objectContaining({ effects: [] }),
    );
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

    // also works when onStillRunning is omitted
    await expect(
      settledChildren(parts as never, {
        tree: TREE,
        signal: new AbortController().signal,
        isEvery: true,
        isLook: true,
        spendDeadlineAt: before + seconds(30),
      }),
    ).resolves.toEqual([]);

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

  it("closedKeyOf separates children, and isUnder includes matching self, descendants, and unreadable runs while excluding unrelated rows", async () => {
    const { parts, queue, clock } = await nonUndoableParts();
    const encoded = (parent: Record<string, unknown>) =>
      JSON.stringify({
        type: "json",
        data: Buffer.from(
          JSON.stringify({
            thread: "t",
            threadId: "t",
            input: {},
            initial: {},
            parent,
            piiPolicies: [],
          }),
        ).toString("base64"),
      });
    const serde = {
      loadsTyped: (_type: string, data: Uint8Array) =>
        Promise.resolve(JSON.parse(Buffer.from(data).toString("utf8"))),
    };
    // give child-1 a valid encoded run with an unrelated parent so row.executionId === executionId is necessary
    await queue.completeByTenantIdAndExecutionId("acme", "child-1", {
      status: ExecutionRecordStatus.Failed,
      failure: "{}",
    });
    const dbFresh = new InMemoryDatabase();
    const queueFresh = new InMemoryChildExecutionQueueRepository(clock, APPLICATION, dbFresh);
    const repoFresh = new InMemoryExecutionLeaseRepository(
      storeClockOf(clock),
      APPLICATION,
      dbFresh,
    );
    const treesFresh = new InMemoryExecutionTreeRepository(dbFresh);
    const partsFresh = {
      ...parts,
      queue: queueFresh,
      leases: executionLeasesOf(repoFresh, clock, NO_LOSS),
      trees: treesFresh,
      serde,
    };
    await queueFresh.saveIfAbsent({
      ...ROW,
      executionId: "child-1",
      workflow: "plain-workflow",
      run: encoded({ executionId: "unrelated-parent" }),
    });
    await queueFresh.saveIfAbsent({
      ...ROW,
      executionId: "child-2",
      workflow: "plain-workflow",
      run: encoded({ executionId: "child-other" }),
    });
    await queueFresh.saveIfAbsent({
      ...ROW,
      executionId: "child-grand",
      workflow: "plain-workflow",
      run: encoded({ executionId: "mid", parent: { executionId: "child-1" } }),
    });
    await queueFresh.saveIfAbsent({
      ...ROW,
      executionId: "child-bad",
      workflow: "plain-workflow",
      run: "{not-json",
    });
    await treesFresh.saveIfAbsentInTree(TREE, closedKeyOf("child-1"), true);
    expect(await treesFresh.findByIdInTree(TREE, "@agboss/child-closed:child-1")).toBe(true);
    expect(await treesFresh.findByIdInTree(TREE, "@agboss/child-closed:child-2")).toBeUndefined();

    // Settling child-1 withdraws child-1 (queued even though closed key exists!), child-grand, and child-bad, leaving child-2
    const takeSpy = vi.spyOn(childTake, "takeChildLease");
    await settledChildren(partsFresh as never, {
      tree: TREE,
      childExecutionId: "child-1",
      isEvery: true,
      signal: new AbortController().signal,
    });
    // child-1 was already closed & queued, so it was withdrawn without taking its lease
    expect(takeSpy.mock.calls.some(([, row]) => row.executionId === "child-1")).toBe(false);
    // unwinding marks were written for child-grand and child-bad, NOT for child-1 itself
    expect(await treesFresh.findByIdInTree(TREE, childUnwindingKeyOf("child-1"))).toBeUndefined();
    expect(await treesFresh.findByIdInTree(TREE, childUnwindingKeyOf("child-grand"))).toBeDefined();
    expect(await treesFresh.findByIdInTree(TREE, childUnwindingKeyOf("child-bad"))).toBeDefined();
    expect(await queueFresh.findByTenantIdAndExecutionId("acme", "child-1")).toBeUndefined();
    expect(await queueFresh.findByTenantIdAndExecutionId("acme", "child-grand")).toBeUndefined();
    expect(await queueFresh.findByTenantIdAndExecutionId("acme", "child-bad")).toBeUndefined();
    expect(await queueFresh.findByTenantIdAndExecutionId("acme", "child-2")).toBeDefined();
    takeSpy.mockRestore();
  });

  it("cancelDeadlineOf, stillRunningRecordOf, and spendOnlyWaitOf cover edge values", async () => {
    const clock = new VirtualClock(new Date("2026-01-01T00:00:00.000Z"));
    const now = clock.now().getTime();
    expect(await cancelDeadlineOf(undefined, TREE, clock)).toBe(now + EXECUTION_LEASE);

    const find = vi.fn();
    const trees = { findByIdInTree: find };
    for (const value of [
      undefined,
      null,
      "string",
      {},
      { requestedAt: 123 },
      { requestedAt: "not-a-date" },
    ]) {
      find.mockResolvedValueOnce(value);
      expect(await cancelDeadlineOf(trees, TREE, clock)).toBe(now + EXECUTION_LEASE);
    }
    find.mockRejectedValueOnce(new Error("down"));
    expect(await cancelDeadlineOf(trees, TREE, clock)).toBe(now + EXECUTION_LEASE);
    const stamp = "2026-01-01T00:00:05.000Z";
    find.mockResolvedValueOnce({ requestedAt: stamp });
    expect(await cancelDeadlineOf(trees, TREE, clock)).toBe(Date.parse(stamp) + EXECUTION_LEASE);
    expect(find).toHaveBeenCalledWith(TREE, CANCEL_REQUEST_KEY);

    expect(stillRunningRecordOf(ROW, clock)).toMatchObject({
      model: "unknown",
      ledgerKey: { id: "unknown:child-still-running:acme:child-1", madeAt: clock.now() },
    });

    const plainDeps = { graph: { nodes: new Map() } };
    const undoableDeps = {
      graph: {
        nodes: new Map([
          [
            "pay",
            { declaration: { kind: ComponentKind.Action, options: { compensateWith: Date } } },
          ],
        ]),
      },
    };
    const parts = {
      clock,
      log: { warn: vi.fn() },
      registry: { depsOf: (wf: string) => (wf === "undoable" ? undoableDeps : plainDeps) },
    };
    const call = { tree: TREE, signal: new AbortController().signal, spendDeadlineAt: now + 500 };
    expect(
      spendOnlyWaitOf(parts as never, { tree: TREE, signal: call.signal }, [ROW], seconds(1)),
    ).toBe("not-spend-only");
    expect(
      spendOnlyWaitOf(
        parts as never,
        call,
        [
          { ...ROW, workflow: "plain" },
          { ...ROW, workflow: "undoable" },
        ],
        seconds(1),
      ),
    ).toBe("not-spend-only");
    expect(spendOnlyWaitOf(parts as never, call, [{ ...ROW, workflow: "plain" }], seconds(1))).toBe(
      500,
    );
    expect(
      spendOnlyWaitOf(
        parts as never,
        { ...call, spendDeadlineAt: now + 5000 },
        [{ ...ROW, workflow: "plain" }],
        seconds(1),
      ),
    ).toBe(1000);
  });

  it("settledChildren: cancels skip effects handled by pending/completed calls, wait-warning fires once at timeout with joined names, watches close, isLook throws with rootExecutionId, and lease release distinguishes errors", async () => {
    const undoableDeps = (outboundCalls?: object) => ({
      graph: {
        nodes: new Map([
          [
            "pay",
            { declaration: { kind: ComponentKind.Action, options: { compensateWith: Date } } },
          ],
        ]),
      },
      ...(outboundCalls === undefined ? {} : { compensation: { outboundCalls } }),
    });
    const clock = new VirtualClock(new Date("2026-01-01T00:00:00.000Z"));
    const database = new InMemoryDatabase();
    const queue = new InMemoryChildExecutionQueueRepository(clock, APPLICATION, database);
    const repository = new InMemoryExecutionLeaseRepository(
      storeClockOf(clock),
      APPLICATION,
      database,
    );
    const leases = executionLeasesOf(repository, clock, NO_LOSS);
    const trees = new InMemoryExecutionTreeRepository(database);
    const log = { warn: vi.fn() };

    const callRecord = (status: OutboundCallStatus) => ({
      executionId: "child-1",
      step: { nodeId: "pay", visitNumber: 1 },
      status,
    });
    const outboundCalls = { findAllByTenantIdAndRootExecutionId: vi.fn() };
    const parts = {
      queue,
      leases,
      clock,
      timeout: seconds(10),
      serde: {},
      trees,
      log,
      registry: {
        depsOf: (wf: string) =>
          wf === "no-calls"
            ? undoableDeps()
            : wf === "plain"
              ? { graph: { nodes: new Map() } }
              : undoableDeps(outboundCalls),
      },
    };
    const saveLoss = async (execId = "child-1") => {
      await trees.saveIfAbsentInTree(TREE, `@agboss/child-lost:${execId}/0`, [
        { place: "p-1", name: "pay", executionId: execId, step: "pay:1" },
      ]);
    };

    // Pending / completed calls handle the loss on a cancelled tree: nothing kept
    await queue.saveIfAbsent({ ...ROW, executionId: "child-1", workflow: "undo" });
    await queue.claimFirstByStatusQueuedOrderByDepthDesc();
    await queue.completeByTenantIdAndExecutionId("acme", "child-1", {
      status: ExecutionRecordStatus.Failed,
      failure: "{}",
    });
    await saveLoss("child-1");
    const keepSpy = vi.spyOn(trees, "saveIfAbsentInTree");
    const findTreeSpy = vi.spyOn(trees, "findByIdInTree");
    outboundCalls.findAllByTenantIdAndRootExecutionId.mockResolvedValueOnce([
      callRecord(OutboundCallStatus.Pending),
    ]);
    expect(
      await settledChildren(parts as never, {
        tree: TREE,
        signal: new AbortController().signal,
        isCancelled: true,
      }),
    ).toEqual([]);
    expect(keepSpy).not.toHaveBeenCalled();
    // unacknowledgedEffects reads "@agboss/effects-unknown/0" once; keepUnknownEffects must not run when kept is empty
    const unknownReads = findTreeSpy.mock.calls.filter(
      ([, key]) => key === "@agboss/effects-unknown/0",
    );
    expect(unknownReads).toHaveLength(1);
    findTreeSpy.mockRestore();

    outboundCalls.findAllByTenantIdAndRootExecutionId.mockResolvedValueOnce([
      callRecord(OutboundCallStatus.Completed),
    ]);
    expect(
      await settledChildren(parts as never, {
        tree: TREE,
        signal: new AbortController().signal,
        isCancelled: true,
      }),
    ).toEqual([]);
    expect(keepSpy).not.toHaveBeenCalled();

    // Failed call does NOT handle it: kept as unknown
    outboundCalls.findAllByTenantIdAndRootExecutionId.mockResolvedValueOnce([
      callRecord(OutboundCallStatus.Failed),
    ]);
    expect(
      await settledChildren(parts as never, {
        tree: TREE,
        signal: new AbortController().signal,
        isCancelled: true,
      }),
    ).toEqual([{ name: "pay", executionId: "child-1", step: "pay:1" }]);

    // isCancelled=false, missing step, missing outboundCalls, and missing deps all keep the unknown effect without reading outboundCalls unnecessarily
    const dbIso = new InMemoryDatabase();
    const queueIso = new InMemoryChildExecutionQueueRepository(clock, APPLICATION, dbIso);
    const treesIso = new InMemoryExecutionTreeRepository(dbIso);
    const callsIso = {
      findAllByTenantIdAndRootExecutionId: vi.fn(() =>
        Promise.resolve([
          {
            executionId: "c-no-cancel",
            step: { nodeId: "pay", visitNumber: 1 },
            status: OutboundCallStatus.Pending,
          },
          {
            executionId: "c-no-step",
            step: { nodeId: "pay", visitNumber: 1 },
            status: OutboundCallStatus.Pending,
          },
          {
            executionId: "c-no-calls",
            step: { nodeId: "pay", visitNumber: 1 },
            status: OutboundCallStatus.Pending,
          },
          {
            executionId: "c-no-deps",
            step: { nodeId: "pay", visitNumber: 1 },
            status: OutboundCallStatus.Pending,
          },
        ]),
      ),
    };
    const partsIso = {
      ...parts,
      queue: queueIso,
      trees: treesIso,
      leases: { tryHold: vi.fn(), pauseOf: () => Promise.resolve({}) },
      registry: {
        depsOf: (wf: string) =>
          wf === "no-calls"
            ? undoableDeps()
            : wf === "no-deps"
              ? undefined
              : undoableDeps(callsIso),
      },
    };
    await queueIso.saveIfAbsent({ ...ROW, executionId: "c-no-cancel", workflow: "undo" });
    await queueIso.claimFirstByStatusQueuedOrderByDepthDesc();
    await queueIso.completeByTenantIdAndExecutionId("acme", "c-no-cancel", {
      status: ExecutionRecordStatus.Failed,
      failure: "{}",
    });
    await treesIso.saveIfAbsentInTree(TREE, "@agboss/child-lost:c-no-cancel/0", [
      { place: "p-nc", name: "pay", executionId: "c-no-cancel", step: "pay:1" },
    ]);
    expect(
      await settledChildren(partsIso as never, {
        tree: TREE,
        signal: new AbortController().signal,
        isCancelled: false,
      }),
    ).toEqual([{ name: "pay", executionId: "c-no-cancel", step: "pay:1" }]);
    expect(callsIso.findAllByTenantIdAndRootExecutionId).not.toHaveBeenCalled();

    await queueIso.saveIfAbsent({ ...ROW, executionId: "c-no-step", workflow: "undo" });
    await queueIso.claimFirstByStatusQueuedOrderByDepthDesc();
    await queueIso.completeByTenantIdAndExecutionId("acme", "c-no-step", {
      status: ExecutionRecordStatus.Failed,
      failure: "{}",
    });
    await treesIso.saveIfAbsentInTree(TREE, "@agboss/child-lost:c-no-step/0", [
      { place: "p-ns", name: "pay-no-step", executionId: "c-no-step" },
    ]);
    await queueIso.saveIfAbsent({ ...ROW, executionId: "c-no-calls", workflow: "no-calls" });
    await queueIso.claimFirstByStatusQueuedOrderByDepthDesc();
    await queueIso.completeByTenantIdAndExecutionId("acme", "c-no-calls", {
      status: ExecutionRecordStatus.Failed,
      failure: "{}",
    });
    await treesIso.saveIfAbsentInTree(TREE, "@agboss/child-lost:c-no-calls/0", [
      { place: "p-ncs", name: "pay-no-calls", executionId: "c-no-calls", step: "pay:1" },
    ]);
    await queueIso.saveIfAbsent({ ...ROW, executionId: "c-no-deps", workflow: "no-deps" });
    await queueIso.claimFirstByStatusQueuedOrderByDepthDesc();
    await queueIso.completeByTenantIdAndExecutionId("acme", "c-no-deps", {
      status: ExecutionRecordStatus.Failed,
      failure: "{}",
    });
    await treesIso.saveIfAbsentInTree(TREE, "@agboss/child-lost:c-no-deps/0", [
      { place: "p-nd", name: "pay-no-deps", executionId: "c-no-deps", step: "pay:1" },
    ]);
    expect(
      await settledChildren(partsIso as never, {
        tree: TREE,
        signal: new AbortController().signal,
        isCancelled: true,
      }),
    ).toEqual(
      expect.arrayContaining([
        { name: "pay-no-step", executionId: "c-no-step" },
        { name: "pay-no-calls", executionId: "c-no-calls", step: "pay:1" },
        { name: "pay-no-deps", executionId: "c-no-deps", step: "pay:1" },
      ]),
    );
    expect(callsIso.findAllByTenantIdAndRootExecutionId).toHaveBeenCalledTimes(1);

    // Once marked told, hold=true still reports effects while hold=undefined acknowledges them
    await markEffectsTold({ trees: treesIso, tree: TREE });
    expect(
      await settledChildren(partsIso as never, {
        tree: TREE,
        signal: new AbortController().signal,
      }),
    ).toEqual([]);
    const heldPartsIso = {
      ...partsIso,
      leases: { tryHold: vi.fn(), pauseOf: () => Promise.resolve({ hold: { reason: "x" } }) },
    };
    expect(
      await settledChildren(heldPartsIso as never, {
        tree: TREE,
        signal: new AbortController().signal,
      }),
    ).toHaveLength(4);

    // Running undoable child with isLook=true throws ExecutionLeaseLostError carrying rootExecutionId
    const db2 = new InMemoryDatabase();
    const queue2 = new InMemoryChildExecutionQueueRepository(clock, APPLICATION, db2);
    const repo2 = new InMemoryExecutionLeaseRepository(storeClockOf(clock), APPLICATION, db2);
    const leases2 = executionLeasesOf(repo2, clock, NO_LOSS);
    const trees2 = new InMemoryExecutionTreeRepository(db2);
    const warn2 = vi.fn();
    const parts2 = {
      queue: queue2,
      leases: leases2,
      clock,
      timeout: seconds(10),
      serde: {},
      trees: trees2,
      log: { warn: warn2 },
      registry: { depsOf: () => undoableDeps(outboundCalls) },
    };
    await queue2.saveIfAbsent({ ...ROW, executionId: "r-1", workflow: "undo" });
    await queue2.saveIfAbsent({ ...ROW, executionId: "r-2", workflow: "undo" });
    const c1 = await queue2.claimFirstByStatusQueuedOrderByDepthDesc();
    const c2 = await queue2.claimFirstByStatusQueuedOrderByDepthDesc();
    if (c1 === undefined || c2 === undefined) throw new Error("missing claims");
    const l1 = await repo2.acquire("acme", "r-1", minutes(1));
    const l2 = await repo2.acquire("acme", "r-2", minutes(1));
    if (l1 === undefined || l2 === undefined) throw new Error("missing leases");

    await expect(
      settledChildren(parts2 as never, {
        tree: TREE,
        signal: new AbortController().signal,
        isLook: true,
      }),
    ).rejects.toMatchObject({
      name: ExecutionLeaseLostError.name,
      rootExecutionId: "root-1",
    });

    // Wait warning fires once when elapsed === timeout, joins child names with ", ", and closes watches
    const closeSpy = vi.fn();
    const origWatch = remoteChildSignals.watchEnd.bind(remoteChildSignals);
    vi.spyOn(remoteChildSignals, "watchEnd").mockImplementation((key) => {
      const w = origWatch(key);
      return { signal: w.signal, close: closeSpy };
    });
    const sleepSpy = vi.spyOn(clock, "sleep");
    const waiting = settledChildren(parts2 as never, {
      tree: TREE,
      signal: new AbortController().signal,
    });
    await clock.advance(seconds(9));
    expect(warn2).not.toHaveBeenCalled();
    await clock.advance(seconds(1));
    expect(warn2).toHaveBeenCalledOnce();
    expect(warn2).toHaveBeenCalledWith(
      "compensation.child-still-running",
      expect.stringContaining("undo (r-1), undo (r-2)"),
      { executionId: "root-1", tenantId: "acme" },
    );
    await clock.advance(seconds(5));
    expect(warn2).toHaveBeenCalledOnce();
    expect(closeSpy).toHaveBeenCalled();
    await repo2.release(l1);
    await repo2.release(l2);
    await clock.advance(seconds(2));
    await waiting;
    sleepSpy.mockRestore();

    // Closed running child calls requeuedClaim and releases with isRetired=true; error releases with isRetired=false
    const db3 = new InMemoryDatabase();
    const queue3 = new InMemoryChildExecutionQueueRepository(clock, APPLICATION, db3);
    const repo3 = new InMemoryExecutionLeaseRepository(storeClockOf(clock), APPLICATION, db3);
    const trees3 = new InMemoryExecutionTreeRepository(db3);
    await queue3.saveIfAbsent({ ...ROW, executionId: "rr-1", workflow: "plain" });
    await queue3.claimFirstByStatusQueuedOrderByDepthDesc();
    const release = vi.fn(() => Promise.resolve());
    const requeueSpy = vi.spyOn(lookPacing, "requeuedClaim").mockResolvedValueOnce(true);
    const takeSpy = vi
      .spyOn(childTake, "takeChildLease")
      .mockResolvedValueOnce({ release } as never);
    const parts3 = {
      queue: queue3,
      leases: executionLeasesOf(repo3, clock, NO_LOSS),
      clock,
      timeout: seconds(10),
      serde: {},
      trees: trees3,
      log: { warn: vi.fn() },
      registry: { depsOf: () => ({ graph: { nodes: new Map() } }) },
    };
    await settledChildren(parts3 as never, {
      tree: TREE,
      isEvery: true,
      signal: new AbortController().signal,
    });
    expect(takeSpy).toHaveBeenCalledWith(
      parts3,
      expect.objectContaining({ executionId: "rr-1" }),
      false,
    );
    expect(requeueSpy).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledWith({ isRetired: true });
    expect(await trees3.findByIdInTree(TREE, closedKeyOf("rr-1"))).toBe(true);

    // When closing throws, lease is released with isRetired=false
    await queue3.saveIfAbsent({ ...ROW, executionId: "rr-2", workflow: "plain" });
    const release2 = vi.fn(() => Promise.resolve());
    takeSpy.mockResolvedValueOnce({ release: release2 } as never);
    vi.spyOn(trees3, "saveIfAbsentInTree").mockRejectedValueOnce(new Error("boom"));
    await expect(
      settledChildren(parts3 as never, {
        tree: TREE,
        isEvery: true,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("boom");
    expect(release2).toHaveBeenCalledWith({ isRetired: false });
    takeSpy.mockRestore();
    requeueSpy.mockRestore();

    // Non-running (Queued) row does not call requeuedClaim; empty rows does not call owed.settled; hold check passes boolean
    const db4 = new InMemoryDatabase();
    const queue4 = new InMemoryChildExecutionQueueRepository(clock, APPLICATION, db4);
    const trees4 = new InMemoryExecutionTreeRepository(db4);
    const recordOwedEffects = vi.fn(() => Promise.resolve());
    const parts4 = {
      queue: queue4,
      leases: {
        tryHold: () => Promise.resolve({ release: () => Promise.resolve() }),
        pauseOf: () => Promise.resolve({ hold: { reason: "x" } }),
      },
      clock,
      timeout: seconds(10),
      serde: {},
      trees: trees4,
      log: { warn: vi.fn() },
      history: { recordOwedEffects },
      registry: { depsOf: () => ({ graph: { nodes: new Map() } }) },
    };
    await settledChildren(parts4 as never, {
      tree: TREE,
      lease: { leaseExecutionId: "root-1", token: 1 },
      signal: new AbortController().signal,
    });
    expect(recordOwedEffects).not.toHaveBeenCalled();

    await queue4.saveIfAbsent({ ...ROW, executionId: "q-only", workflow: "plain" });
    const reqSpy4 = vi.spyOn(lookPacing, "requeuedClaim");
    await settledChildren(parts4 as never, {
      tree: TREE,
      isEvery: true,
      signal: new AbortController().signal,
    });
    expect(reqSpy4).not.toHaveBeenCalled();
    reqSpy4.mockRestore();

    // Held tree returns unacknowledged (even when acknowledged key absent, check predicate is invoked)
    await keepUnknownEffects({ trees: trees4, tree: TREE }, "child-1", [
      { name: "pay", executionId: "child-1" },
    ]);
    expect(
      await settledChildren(parts4 as never, {
        tree: TREE,
        signal: new AbortController().signal,
      }),
    ).toEqual([{ name: "pay", executionId: "child-1" }]);

    // Non-undoable finished row does not call namedLosses even when isEvery=true
    await queue4.saveIfAbsent({ ...ROW, executionId: "nu-1", workflow: "plain" });
    await queue4.claimFirstByStatusQueuedOrderByDepthDesc();
    await queue4.completeByTenantIdAndExecutionId("acme", "nu-1", {
      status: ExecutionRecordStatus.Failed,
      failure: "{}",
    });
    await trees4.saveIfAbsentInTree(TREE, "@agboss/child-lost:nu-1/0", [
      { place: "p-nu", name: "pay-nu", executionId: "nu-1", step: "pay:1" },
    ]);
    expect(
      await settledChildren(parts4 as never, {
        tree: TREE,
        isEvery: true,
        signal: new AbortController().signal,
      }),
    ).toEqual([{ name: "pay", executionId: "child-1" }]);

    // Non-undoable queued row is ignored when isEvery is omitted; Running row with closedKey still takes lease
    const db5 = new InMemoryDatabase();
    const queue5 = new InMemoryChildExecutionQueueRepository(clock, APPLICATION, db5);
    const repo5 = new InMemoryExecutionLeaseRepository(storeClockOf(clock), APPLICATION, db5);
    const trees5 = new InMemoryExecutionTreeRepository(db5);
    const parts5 = {
      queue: queue5,
      leases: executionLeasesOf(repo5, clock, NO_LOSS),
      clock,
      timeout: seconds(10),
      serde: {},
      trees: trees5,
      log: { warn: vi.fn() },
      registry: {
        depsOf: (wf: string) => (wf === "undo" ? undoableDeps() : { graph: { nodes: new Map() } }),
      },
    };
    await queue5.saveIfAbsent({ ...ROW, executionId: "skip-plain", workflow: "plain" });
    await settledChildren(parts5 as never, { tree: TREE, signal: new AbortController().signal });
    expect(await queue5.findByTenantIdAndExecutionId("acme", "skip-plain")).toBeDefined();

    // Unrelated finished undoable sibling does not have its loss kept when settling childExecutionId
    const sibSerde = {
      loadsTyped: (_type: string, data: Uint8Array) =>
        Promise.resolve(JSON.parse(Buffer.from(data).toString("utf8"))),
    };
    const sibRun = JSON.stringify({
      type: "json",
      data: Buffer.from(
        JSON.stringify({
          thread: "t",
          threadId: "t",
          input: {},
          initial: {},
          parent: { executionId: "other-root" },
          piiPolicies: [],
        }),
      ).toString("base64"),
    });
    await queue5.saveIfAbsent({ ...ROW, executionId: "sib-undo", workflow: "undo", run: sibRun });
    await queue5.claimFirstByStatusQueuedOrderByDepthDesc();
    await queue5.completeByTenantIdAndExecutionId("acme", "sib-undo", {
      status: ExecutionRecordStatus.Failed,
      failure: "{}",
    });
    await trees5.saveIfAbsentInTree(TREE, "@agboss/child-lost:sib-undo/0", [
      { place: "p-sib", name: "pay-sib", executionId: "sib-undo", step: "pay:1" },
    ]);
    expect(
      await settledChildren({ ...parts5, serde: sibSerde } as never, {
        tree: TREE,
        childExecutionId: "target-child",
        signal: new AbortController().signal,
      }),
    ).toEqual([]);

    // Running row checks closedKey only once (in aheadOf), not a second time in settledNow
    await queue5.saveIfAbsent({ ...ROW, executionId: "run-open", workflow: "plain" });
    await queue5.claimFirstByStatusQueuedOrderByDepthDesc();
    const findClosedSpy = vi.spyOn(trees5, "findByIdInTree");
    await settledChildren(parts5 as never, {
      tree: TREE,
      isEvery: true,
      signal: new AbortController().signal,
    });
    expect(
      findClosedSpy.mock.calls.filter(([, key]) => key === closedKeyOf("run-open")),
    ).toHaveLength(1);
    findClosedSpy.mockRestore();
  });

  it("overOf excludes running/queued rows even when they are undoable and meant", async () => {
    const clock = new VirtualClock();
    const database = new InMemoryDatabase();
    const queue = new InMemoryChildExecutionQueueRepository(clock, APPLICATION, database);
    const repository = new InMemoryExecutionLeaseRepository(
      storeClockOf(clock),
      APPLICATION,
      database,
    );
    const leases = executionLeasesOf(repository, clock, NO_LOSS);
    const trees = new InMemoryExecutionTreeRepository(database);
    const undoableDeps = {
      graph: {
        nodes: new Map([
          [
            "pay",
            { declaration: { kind: ComponentKind.Action, options: { compensateWith: Date } } },
          ],
        ]),
      },
    };
    const parts = {
      queue,
      leases,
      clock,
      timeout: seconds(10),
      serde: {},
      trees,
      log: { warn: vi.fn() },
      registry: { depsOf: () => undoableDeps },
    };
    const runningRow: QueuedChildExecution = {
      ...ROW,
      executionId: "still-running",
      workflow: "undo",
      status: ExecutionRecordStatus.Running,
    };
    const queuedRow: QueuedChildExecution = {
      ...ROW,
      executionId: "still-queued",
      workflow: "undo",
      status: ExecutionRecordStatus.Queued,
    };
    const failedRow: QueuedChildExecution = {
      ...ROW,
      executionId: "already-failed",
      workflow: "undo",
      status: ExecutionRecordStatus.Failed,
    };
    const call = { tree: TREE, signal: new AbortController().signal };
    const over = await overOf(parts as never, call, [runningRow, queuedRow, failedRow]);
    expect(over.map((row) => row.executionId)).toEqual(["already-failed"]);
  });

  it("settledChildren does not treat a Running row as queued if closedKey appears concurrently after aheadOf", async () => {
    const clock = new VirtualClock();
    const database = new InMemoryDatabase();
    const queue = new InMemoryChildExecutionQueueRepository(clock, APPLICATION, database);
    const repository = new InMemoryExecutionLeaseRepository(
      storeClockOf(clock),
      APPLICATION,
      database,
    );
    const leases = executionLeasesOf(repository, clock, NO_LOSS);
    const trees = new InMemoryExecutionTreeRepository(database);
    const parts = {
      queue,
      leases,
      clock,
      timeout: seconds(10),
      serde: {},
      trees,
      log: { warn: vi.fn() },
      registry: { depsOf: () => ({ graph: { nodes: new Map() } }) },
    };
    await queue.saveIfAbsent({ ...ROW, executionId: "race-run", workflow: "plain" });
    const claimed = await queue.claimFirstByStatusQueuedOrderByDepthDesc();
    if (claimed?.status !== ExecutionRecordStatus.Running)
      throw new Error("expected race-run to be Running");
    const findClosedSpy = vi.spyOn(trees, "findByIdInTree");
    let closedReads = 0;
    findClosedSpy.mockImplementation((_tree, key) => {
      if (key === closedKeyOf("race-run")) {
        closedReads += 1;
        return Promise.resolve(closedReads === 1 ? undefined : true);
      }
      return Promise.resolve(undefined);
    });
    const takeSpy = vi.spyOn(childTake, "takeChildLease");
    await settledChildren(parts as never, {
      tree: TREE,
      isEvery: true,
      signal: new AbortController().signal,
    });
    expect(takeSpy.mock.calls.some(([, row]) => row.executionId === "race-run")).toBe(true);
    expect(closedReads).toBe(1);
    takeSpy.mockRestore();
    findClosedSpy.mockRestore();
  });
});
