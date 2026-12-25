/**
 * #1286: a started process that waits for a child of its own is the only one told that the child runs, so it is the one that puts the
 * child back in the queue when its worker died. A child whose worker lives stays that worker's.
 */
import { describe, expect, it, vi } from "vitest";
import { lostEffectsOf } from "../../src/app/remote/child-losses.js";
import { startTargetWorker } from "../../src/app/remote/child-target-worker.js";
import type { ChildWorkerParts } from "../../src/app/remote/child-workers.js";
import { ChildPlacement } from "../../src/flow/child-placement.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { SILENT_LOG } from "../../src/infrastructure/logger.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { applicationOn } from "../infrastructure/contracts/store-kinds.js";
import { settle } from "./fixtures/fence-takeover.js";

const childEffectsOf = vi.hoisted(() => vi.fn());
vi.mock("../../src/app/remote/effects-under-way.js", () => ({ childEffectsOf }));

const { IsolatedWorker } = ChildPlacement;

/** What the take of a lease passes on, as far as this test's lease store reads it. */
interface Take {
  readonly onLost?: () => Promise<void>;
}

/** The process of `parent`, at work, and its child `child`, claimed by a process of its own; `childLease` answers for that child's lease. */
async function rigOf(
  childLease: (take?: Take) => Promise<unknown>,
  { isHeld = false, rootStatus = "running" } = {},
) {
  const clock = new VirtualClock();
  const queue = new InMemoryChildExecutionQueueRepository(
    clock,
    applicationOn("isolated", "fork"),
    new InMemoryDatabase(),
  );
  for (const id of ["parent", "child"])
    await queue.saveIfAbsent(queuedChild(id, { tenantId: "a", placement: IsolatedWorker }));
  const child = await queue.claimIsolatedWorkerByTenantIdAndExecutionId("a", "child");
  if (child === undefined) throw new Error("the child is claimed");
  let end = (): void => undefined;
  const ended = new Promise<undefined>((resolve) => {
    end = () => {
      resolve(undefined);
    };
  });
  const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const parts: ChildWorkerParts = {
    queue,
    trees,
    clock,
    registry: { depsOf: () => undefined },
    log: SILENT_LOG,
    interruption: new AbortController().signal,
    records: { findByTenantIdAndRunId: () => Promise.resolve({ status: rootStatus }) },
    leases: {
      pauseOf: () => Promise.resolve(isHeld ? { hold: { reason: "takeover-limit" } } : {}),
      tryHold: ({ rootExecutionId }: { rootExecutionId: string }, take?: Take) =>
        rootExecutionId === "child" ? childLease(take) : ended,
    },
  } as never;
  const worker = startTargetWorker(parts, {
    tenantId: "a",
    executionId: "parent",
    onEnded: () => undefined,
  });
  await settle();
  return {
    queue,
    /** The parent's wait says that the child runs, as it does at each of its looks. */
    running: async (): Promise<void> => {
      remoteChildSignals.running(child);
      await settle();
    },
    statusOfChild: async () => (await queue.findByTenantIdAndExecutionId("a", "child"))?.status,
    /** The payments a dead worker of the child may have made, as the tree's end reads them. */
    lostOfChild: () => lostEffectsOf(parts, child),
    end: async (): Promise<void> => {
      end();
      await worker.stop();
    },
  };
}

describe("#1286: a started process waits for a child whose worker died", () => {
  it("the lease ran out: the child is queued again, and its lease given back after that", async () => {
    const statuses: unknown[] = [];
    const rig = await rigOf(() =>
      Promise.resolve({
        release: async () => {
          statuses.push(await rig.statusOfChild());
        },
      }),
    );

    await rig.running();

    expect(statuses).toEqual([ExecutionRecordStatus.Queued]);
    expect(await rig.statusOfChild()).toBe(ExecutionRecordStatus.Queued);
    await rig.end();
  });

  it("the lease is still its worker's: the child stays that one's", async () => {
    const rig = await rigOf(() => Promise.resolve(undefined));

    await rig.running();

    expect(await rig.statusOfChild()).toBe(ExecutionRecordStatus.Running);
    await rig.end();
  });

  it("#1878: the tree is held: the child stays as it is until the lift", async () => {
    let asked = 0;
    const rig = await rigOf(
      () => {
        asked += 1;
        return Promise.resolve({ release: () => Promise.resolve() });
      },
      { isHeld: true },
    );

    await rig.running();

    expect(asked).toBe(0);
    expect(await rig.statusOfChild()).toBe(ExecutionRecordStatus.Running);
    await rig.end();
  });

  it.each([
    ["failed", ExecutionRecordStatus.Running, 0],
    ["paused", ExecutionRecordStatus.Queued, 1],
  ])(
    "#1892 the root is %s: the child is %s after its parent's look, its lease asked for %i times",
    async (rootStatus, status, times) => {
      let asked = 0;
      const rig = await rigOf(
        () => {
          asked += 1;
          return Promise.resolve({ release: () => Promise.resolve() });
        },
        { rootStatus },
      );

      await rig.running();

      expect(await rig.statusOfChild()).toBe(status);
      expect(asked).toBe(times);
      await rig.end();
    },
  );

  it("the child ended meanwhile: its lease is not asked for", async () => {
    let asked = 0;
    const rig = await rigOf(() => {
      asked += 1;
      return Promise.resolve(undefined);
    });
    await rig.queue.completeByTenantIdAndExecutionId("a", "child", {
      status: ExecutionRecordStatus.Answered,
    });

    await rig.running();

    expect(asked).toBe(0);
    await rig.end();
  });

  it("a store that fails is asked again at the parent's next look", async () => {
    let asked = 0;
    const rig = await rigOf(() => {
      asked += 1;
      return asked === 1
        ? Promise.reject(new Error("the store is down"))
        : Promise.resolve({ release: () => Promise.resolve() });
    });

    await rig.running();
    expect(await rig.statusOfChild()).toBe(ExecutionRecordStatus.Running);
    await rig.running();

    expect(await rig.statusOfChild()).toBe(ExecutionRecordStatus.Queued);
    await rig.end();
  });

  it("a queue that fails gives the child's lease back, and the next look puts the child back", async () => {
    let released = 0;
    const rig = await rigOf(() =>
      Promise.resolve({
        release: () => {
          released += 1;
          return Promise.resolve();
        },
      }),
    );
    vi.spyOn(rig.queue, "requeueIfClaimed").mockRejectedValueOnce(new Error("the store is down"));

    await rig.running();
    expect(await rig.statusOfChild()).toBe(ExecutionRecordStatus.Running);
    expect(released).toBe(1);
    await rig.running();

    expect(await rig.statusOfChild()).toBe(ExecutionRecordStatus.Queued);
    expect(released).toBe(2);
    await rig.end();
  });

  it("a process whose own child ended listens no more", async () => {
    let asked = 0;
    const rig = await rigOf(() => {
      asked += 1;
      return Promise.resolve(undefined);
    });
    await rig.end();

    await rig.running();

    expect(asked).toBe(0);
  });

  it("what the dead worker had under way is written down before its lease is given back (#1850)", async () => {
    childEffectsOf.mockResolvedValue({
      underWay: [{ place: "place-1", effect: { name: "pay-action", executionId: "child" } }],
      succeeded: new Set(),
    });
    const lostAtRelease: unknown[] = [];
    // as the lease store: the take after a dead worker is told of the loss before it gives the lease
    const rig = await rigOf(async (take) => {
      await take?.onLost?.();
      return {
        release: async () => {
          lostAtRelease.push(await rig.lostOfChild());
        },
      };
    });

    await rig.running();

    const paid = [{ name: "pay-action", executionId: "child", run: 1 }];
    expect(lostAtRelease).toEqual([paid]);
    // queued again: the next claim is no takeover any more, and still knows of the payment
    expect(await rig.statusOfChild()).toBe(ExecutionRecordStatus.Queued);
    expect(await rig.lostOfChild()).toEqual(paid);
    await rig.end();
  });
});
