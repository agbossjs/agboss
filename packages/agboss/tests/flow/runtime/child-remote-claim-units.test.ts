/**
 * #1356 (mutation shard `once-child`): the claim timeout of an `OtherWorker` child on its own — when a parent gives its
 * child up (only an `OtherWorker` child that is still queued, once it waited the timeout, and only if the queue still
 * has it to withdraw), what the parent's step fails with, and the claim that won the race, which the parent reads again.
 */
import { describe, expect, it, vi } from "vitest";
import { fencedRefusalOf, scopeKeyOf } from "../../../src/app/lease-lost.js";
import { withBuild } from "../../../src/application/instance-own-build.js";
import { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { ChildPlacement } from "../../../src/flow/child-placement.js";
import type {
  RemoteChildren,
  RemoteChildSite,
} from "../../../src/flow/runtime/remote/remote-child.js";
import { recordToolCost } from "../../../src/finops/usage.js";
import {
  assertNotResting,
  BegunChildLeft,
  isWithdrawn,
  lostToClaim,
  savedChild,
} from "../../../src/flow/runtime/remote/remote-claim.js";
import type { QueuedChildExecution } from "../../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record.repository.js";

const NOW = new Date("2026-01-01T00:00:10.000Z");

const siteOf = (
  withdraw: (tenant: string, execution: string) => Promise<boolean>,
  changes: Record<string, unknown> = {},
) =>
  ({
    placement: ChildPlacement.OtherWorker,
    tenantId: "acme",
    executionId: "child-1",
    workflow: "vendor-check-workflow",
    children: {
      clock: { now: () => NOW },
      claimTimeout: 5000,
      queue: { withdrawByTenantIdAndExecutionIdIfQueued: withdraw },
    },
    ...changes,
  }) as never;

/** A row queued long before the wait: how long it is queued decides nothing (#1897). */
const rowOf = (status = ExecutionRecordStatus.Queued, queuedAt = new Date(0)) =>
  ({ status, queuedAt }) as never;
const ago = (waited: number): Date => new Date(NOW.getTime() - waited);

/** The wait of a parent whose child no worker ever ran, unless the case says that one did. */
const lostOf = (
  site: RemoteChildSite,
  row: QueuedChildExecution,
  since: Date,
  hasBegun = false,
): Promise<boolean> => lostToClaim(site, row, since, () => Promise.resolve(hasBegun));

const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("#1286 D9: the claim timeout of an OtherWorker child", () => {
  it.each([
    [ChildPlacement.AnyWorker],
    [ChildPlacement.CurrentProcess],
    [ChildPlacement.IsolatedWorker],
  ])("a child of placement %s is never given up", async (placement) => {
    const withdraw = vi.fn(() => Promise.resolve(true));

    const lost = await lostOf(siteOf(withdraw, { placement }), rowOf(), new Date(0));

    expect(lost).toBe(false);
    expect(withdraw).not.toHaveBeenCalled();
  });

  it.each([
    [ExecutionRecordStatus.Running],
    [ExecutionRecordStatus.Answered],
    [ExecutionRecordStatus.Paused],
  ])("a child that is %s, no longer queued, is not withdrawn", async (status) => {
    const withdraw = vi.fn(() => Promise.resolve(true));

    const lost = await lostOf(siteOf(withdraw), rowOf(status), new Date(0));

    expect(lost).toBe(false);
    expect(withdraw).not.toHaveBeenCalled();
  });

  it("a child that waited less than the timeout is left; one at the timeout, or past it, is withdrawn", async () => {
    const withdraw = vi.fn(() => Promise.resolve(true));

    expect(await lostOf(siteOf(withdraw), rowOf(), ago(4999))).toBe(false);
    expect(withdraw).not.toHaveBeenCalled();
    expect(await failureOf(lostOf(siteOf(withdraw), rowOf(), ago(5000)))).toBeInstanceOf(
      StepError.ChildWorkerUnavailable,
    );
    expect(await failureOf(lostOf(siteOf(withdraw), rowOf(), ago(9000)))).toBeInstanceOf(
      StepError.ChildWorkerUnavailable,
    );
    expect(withdraw).toHaveBeenCalledTimes(2);
    expect(withdraw).toHaveBeenCalledWith("acme", "child-1", undefined);
  });

  it("a child queued again while its parent waits has the whole timeout from then on", async () => {
    const withdraw = vi.fn(() => Promise.resolve(true));
    const requeued = (waited: number) => rowOf(ExecutionRecordStatus.Queued, ago(waited));

    expect(await lostOf(siteOf(withdraw), requeued(4999), ago(90_000))).toBe(false);
    expect(withdraw).not.toHaveBeenCalled();
    expect(await failureOf(lostOf(siteOf(withdraw), requeued(5000), ago(90_000)))).toMatchObject({
      waitedMs: 5000,
    });
  });

  it("a parent that lost its lease withdraws nothing", async () => {
    const withdraw = vi.fn(() => Promise.resolve(true));
    const lost = new Error("the lease is another instance's");
    const site = siteOf(withdraw, {
      children: {
        clock: { now: () => NOW },
        claimTimeout: 5000,
        queue: { withdrawByTenantIdAndExecutionIdIfQueued: withdraw },
        confirmHeld: () => Promise.reject(lost),
      },
    });

    expect(await failureOf(lostOf(site, rowOf(), ago(6000)))).toBe(lost);
    expect(withdraw).not.toHaveBeenCalled();
  });

  it("the execution's deadline ends the wait when it comes before the timeout, with its own error (#1897)", async () => {
    const withdraw = vi.fn(() => Promise.resolve(true));
    const boundIn = (ms: number) => ({
      bound: {
        deadline: { at: new Date(NOW.getTime() + ms).toISOString(), deadline: 60_000 },
        path: ["start", "vendor-check"],
        usage: [recordToolCost("tool", 3)],
      },
    });
    const wait = (ms: number, waited: number) =>
      lostOf(siteOf(withdraw, boundIn(ms)), rowOf(), ago(waited));

    expect(await wait(1, 3000)).toBe(false);
    expect(withdraw).not.toHaveBeenCalled();
    const error = await failureOf(wait(0, 3000));
    expect(error).toBeInstanceOf(LimitError.Deadline);
    expect(error).toMatchObject({
      deadline: 60_000,
      deadlineAt: NOW,
      path: ["start", "vendor-check"],
      spentUsd: 3,
    });
    // both passed since the last look: the one that came first is told
    expect(await failureOf(wait(-2000, 6000))).toBeInstanceOf(LimitError.Deadline);
    expect(await failureOf(wait(-500, 6000))).toBeInstanceOf(StepError.ChildWorkerUnavailable);
    expect(await failureOf(wait(1, 5000))).toBeInstanceOf(StepError.ChildWorkerUnavailable);
    expect(withdraw).toHaveBeenCalledTimes(4);
  });

  it.each([[ChildPlacement.AnyWorker], [ChildPlacement.IsolatedWorker]])(
    "a queued child of placement %s has no timeout, but the deadline ends its wait",
    async (placement) => {
      const withdraw = vi.fn(() => Promise.resolve(true));
      const wait = (ms: number) => {
        const at = new Date(NOW.getTime() + ms).toISOString();
        const bound = { deadline: { at, deadline: 60_000 }, path: [], usage: [] };
        return lostOf(siteOf(withdraw, { placement, bound }), rowOf(), new Date(0));
      };

      expect(await wait(1)).toBe(false);
      expect(withdraw).not.toHaveBeenCalled();
      expect(await failureOf(wait(0))).toBeInstanceOf(LimitError.Deadline);
      expect(withdraw).toHaveBeenCalledExactlyOnceWith("acme", "child-1", undefined);
    },
  );

  it.each([
    ["beside the queue: the store checks it", true, { leaseExecutionId: "root-1", token: 3 }],
    ["in another database: the store is not asked to", false, undefined],
  ])("the parent's lease, %s", async (_name, areLeasesBesideQueue, given) => {
    const withdraw = vi.fn(() => Promise.resolve(false));
    const site = siteOf(withdraw, {
      children: {
        clock: { now: () => NOW },
        claimTimeout: 5000,
        queue: { withdrawByTenantIdAndExecutionIdIfQueued: withdraw },
        confirmHeld: () => Promise.resolve({ leaseExecutionId: "root-1", token: 3 }),
        areLeasesBesideQueue,
      },
    });

    expect(await lostOf(site, rowOf(), ago(6000))).toBe(true);
    expect(withdraw).toHaveBeenCalledExactlyOnceWith("acme", "child-1", given);
  });

  describe("refused under the lease the parent confirmed", () => {
    const refusal = fencedRefusalOf({ scopeKey: scopeKeyOf("acme", "root-1"), token: 3 });
    /** The parent's token at each confirmation, in turn; the store refuses all but the last one. */
    const refusedSite = (tokens: readonly number[], error: Error = refusal) => {
      const left = [...tokens];
      const confirmHeld = vi.fn(() =>
        Promise.resolve({ leaseExecutionId: "root-1", token: left.shift() ?? 0 }),
      );
      const withdraw = vi.fn((_tenant: string, _execution: string, lease?: { token: number }) =>
        lease?.token === 5 ? Promise.resolve(true) : Promise.reject(error),
      );
      const site = siteOf(withdraw, {
        children: {
          clock: { now: () => NOW },
          claimTimeout: 5000,
          queue: { withdrawByTenantIdAndExecutionIdIfQueued: withdraw },
          confirmHeld,
          areLeasesBesideQueue: true,
        },
      });
      return {
        site,
        confirmHeld,
        tokens: () => withdraw.mock.calls.map(([, , one]) => one?.token),
      };
    };

    it("a parent that took its lease back meanwhile withdraws the child under its new token", async () => {
      const { site, tokens } = refusedSite([3, 4, 5]);

      expect(await failureOf(lostOf(site, rowOf(), ago(6000)))).toBeInstanceOf(
        StepError.ChildWorkerUnavailable,
      );
      expect(tokens()).toEqual([3, 4, 5]);
    });

    it("a parent whose token is still the refused one stops with the refusal", async () => {
      const { site, tokens } = refusedSite([3, 3]);

      expect(await failureOf(lostOf(site, rowOf(), ago(6000)))).toBe(refusal);
      expect(tokens()).toEqual([3]);
    });

    it("a store that fails is not asked again", async () => {
      const down = new Error("the store is down");
      const { site, confirmHeld, tokens } = refusedSite([3, 5], down);

      expect(await failureOf(lostOf(site, rowOf(), ago(6000)))).toBe(down);
      expect(tokens()).toEqual([3]);
      expect(confirmHeld).toHaveBeenCalledOnce();
    });

    it("a fenced refusal when leases are not beside the queue or cannot be reconfirmed is rethrown", async () => {
      const withdraw = vi.fn(() => Promise.reject(refusal));
      const confirmHeld = vi.fn(() => Promise.resolve(undefined));
      const lease = { leaseExecutionId: "root-1", token: 3 };

      const separate = siteOf(withdraw, {
        children: {
          clock: { now: () => NOW },
          claimTimeout: 5000,
          queue: { withdrawByTenantIdAndExecutionIdIfQueued: withdraw },
          confirmHeld,
          areLeasesBesideQueue: false,
        },
      });
      expect(await failureOf(isWithdrawn(separate, lease))).toBe(refusal);
      expect(confirmHeld).not.toHaveBeenCalled();

      const noConfirm = siteOf(withdraw, {
        children: {
          clock: { now: () => NOW },
          claimTimeout: 5000,
          queue: { withdrawByTenantIdAndExecutionIdIfQueued: withdraw },
          areLeasesBesideQueue: true,
        },
      });
      expect(await failureOf(isWithdrawn(noConfirm, lease))).toBe(refusal);

      const lostLease = siteOf(withdraw, {
        children: {
          clock: { now: () => NOW },
          claimTimeout: 5000,
          queue: { withdrawByTenantIdAndExecutionIdIfQueued: withdraw },
          confirmHeld,
          areLeasesBesideQueue: true,
        },
      });
      expect(await failureOf(isWithdrawn(lostLease, lease))).toBe(refusal);
      expect(confirmHeld).toHaveBeenCalledOnce();
    });
  });

  it("a claim that won the race against the deadline is the parent's to read again too", async () => {
    const withdraw = vi.fn(() => Promise.resolve(false));
    const bound = { deadline: { at: NOW.toISOString(), deadline: 60_000 }, path: [], usage: [] };

    expect(await lostOf(siteOf(withdraw, { bound }), rowOf(), ago(1000))).toBe(true);
  });

  it("a claim that won the race is the parent's to read again: true, nothing thrown", async () => {
    const withdraw = vi.fn(() => Promise.resolve(false));

    expect(await lostOf(siteOf(withdraw), rowOf(), ago(6000))).toBe(true);
    expect(withdraw).toHaveBeenCalledWith("acme", "child-1", undefined);
  });

  it("a child that was withdrawn fails its parent's step, naming the child, the workflow and the wait", async () => {
    const withdraw = vi.fn(() => Promise.resolve(true));

    const error = await failureOf(lostOf(siteOf(withdraw), rowOf(), ago(6000)));

    expect(error).toBeInstanceOf(StepError.ChildWorkerUnavailable);
    expect(error).toMatchObject({
      childExecutionId: "child-1",
      workflow: "vendor-check-workflow",
      waitedMs: 6000,
      message:
        'Child workflow "vendor-check-workflow" (execution child-1) was claimed by no other worker in 6000 ms: ChildPlacement.OtherWorker never runs on the instance that launched it',
      details: { childExecutionId: "child-1", workflow: "vendor-check-workflow", waitedMs: 6000 },
    });
  });
});

describe("#1897: a child given up after a worker had run it", () => {
  /** The child's site; `status`: what its row says when its parent looks once more. */
  const begunSite = (isUndoable: boolean, status: ExecutionRecordStatus | undefined) => {
    const withdraw = vi.fn(() => Promise.resolve(true));
    const find = vi.fn(() => Promise.resolve(status === undefined ? undefined : { status }));
    const queue = {
      withdrawByTenantIdAndExecutionIdIfQueued: withdraw,
      findByTenantIdAndExecutionId: find,
    };
    const children = { clock: { now: () => NOW }, claimTimeout: 5000, queue };
    return { withdraw, find, site: siteOf(withdraw, { isUndoable, children }) };
  };

  it("stays queued when it can be undone: its undo closes it", async () => {
    const { withdraw, find, site } = begunSite(true, ExecutionRecordStatus.Queued);

    const error = await failureOf(lostOf(site, rowOf(), ago(5000), true));

    expect(error).toBeInstanceOf(BegunChildLeft);
    expect(error).toMatchObject({
      name: "BegunChildLeft",
      message: expect.stringContaining("was claimed by no other worker in 5000 ms"),
      failure: { waitedMs: 5000, childExecutionId: "child-1" },
    });
    expect(find).toHaveBeenCalledExactlyOnceWith("acme", "child-1");
    expect(withdraw).not.toHaveBeenCalled();
  });

  it.each([[ExecutionRecordStatus.Running], [undefined]])(
    "is its parent's to read again when its row is %s by then",
    async (status) => {
      const { withdraw, site } = begunSite(true, status);

      expect(await lostOf(site, rowOf(), ago(5000), true)).toBe(true);
      expect(withdraw).not.toHaveBeenCalled();
    },
  );

  it("is withdrawn at once when there is nothing to undo, and ends as one that had begun", async () => {
    const { withdraw, site } = begunSite(false, ExecutionRecordStatus.Queued);

    const error = await failureOf(lostOf(site, rowOf(), ago(5000), true));

    expect(error).toBeInstanceOf(BegunChildLeft);
    expect(withdraw).toHaveBeenCalledExactlyOnceWith("acme", "child-1", undefined);
  });

  it("is withdrawn at once when no worker ran it, undoable or not", async () => {
    const { withdraw, site } = begunSite(true, ExecutionRecordStatus.Queued);

    const error = await failureOf(lostOf(site, rowOf(), ago(5000)));

    expect(error).toBeInstanceOf(StepError.ChildWorkerUnavailable);
    expect(withdraw).toHaveBeenCalledOnce();
  });
});

describe("#1882: the wait of a parent whose tree lets no new step start", () => {
  const paused = new Error("paused");
  const running = rowOf(ExecutionRecordStatus.Running);
  const restingSite = (isIdle: () => Promise<boolean>) =>
    ({
      tenantId: "acme",
      executionId: "child-1",
      children: { isIdle, stoppedAfterStep: () => paused },
    }) as never;

  it("goes on while nothing stops the tree, nobody asked who runs the child", async () => {
    const isIdle = vi.fn(() => Promise.resolve(true));

    const site = { children: { isIdle, stoppedAfterStep: () => undefined } } as never;
    await expect(assertNotResting(site, running)).resolves.toBeUndefined();
    await expect(
      assertNotResting({ children: { isIdle } } as never, running),
    ).resolves.toBeUndefined();
    expect(isIdle).not.toHaveBeenCalled();
  });

  it("ends with the pause for a child still queued, nobody asked who runs it", async () => {
    const isIdle = vi.fn(() => Promise.resolve(false));

    await expect(assertNotResting(restingSite(isIdle), rowOf())).rejects.toBe(paused);
    expect(isIdle).not.toHaveBeenCalled();
  });

  it("ends with the pause for a claimed child nobody runs, and waits on while a worker runs it", async () => {
    const isIdle = vi.fn(() => Promise.resolve(true));

    await expect(assertNotResting(restingSite(isIdle), running)).rejects.toBe(paused);
    expect(isIdle).toHaveBeenCalledExactlyOnceWith(running);
    await expect(
      assertNotResting(
        restingSite(() => Promise.resolve(false)),
        running,
      ),
    ).resolves.toBeUndefined();
  });
});

describe("#1614: the snapshot a queued child names", () => {
  /** A child's site whose queue and snapshot tell the order they are asked in. */
  const asked = (isQueued: boolean, keepSnapshot?: RemoteChildren["keepSnapshot"]) => {
    const calls: string[] = [];
    const site = siteOf(() => Promise.resolve(false), {
      checkpointer: {
        serde: { dumpsTyped: () => Promise.resolve(["json", new Uint8Array()]) },
      },
      children: {
        clock: { now: () => NOW },
        queue: {
          saveIfAbsent: () => {
            calls.push("row");
            return Promise.resolve(isQueued);
          },
        },
        ...(keepSnapshot === undefined
          ? {}
          : {
              keepSnapshot: (child: QueuedChildExecution) => {
                calls.push("snapshot");
                return keepSnapshot(child);
              },
            }),
      },
    });
    return { calls, site };
  };

  /** What a child is queued with: its tenant's weight goes on the row (#1616). */
  const RUN = { initial: { contexts: { tenant: { weight: 1 } } } } as never;

  it("is looked after once the row is there, never before it", async () => {
    const { calls, site } = asked(true, () => Promise.resolve());

    expect(await savedChild(site, RUN)).toBe(true);
    expect(calls).toEqual(["row", "snapshot"]);
  });

  it("is looked after for a child that was queued before too; an instance with no build looks after none", async () => {
    const before = asked(false, () => Promise.resolve());
    expect(await savedChild(before.site, RUN)).toBe(false);
    expect(before.calls).toEqual(["row", "snapshot"]);

    const plain = asked(true);
    expect(await savedChild(plain.site, RUN)).toBe(true);
    expect(plain.calls).toEqual(["row"]);
  });

  it("is the instance's own build's to keep; a store that does not answer fails no child, and the log says so", async () => {
    const keepSnapshot = vi.fn(() => Promise.resolve());
    const warn = vi.fn();
    const remoteChildren = {} as RemoteChildren;
    const parts = withBuild(
      { infrastructure: {} as never, ownBuild: { keepSnapshot, log: { warn } } as never },
      { remoteChildren },
    );
    const child = { tenantId: "default", executionId: "child-1" } as QueuedChildExecution;

    await parts.remoteChildren.keepSnapshot?.(child);
    expect(keepSnapshot).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();

    keepSnapshot.mockRejectedValueOnce(new Error("the store blinked"));
    await parts.remoteChildren.keepSnapshot?.(child);
    expect(warn.mock.calls).toEqual([
      [
        "child-queue.snapshot-unsaved",
        "child child-1 is queued; whether the snapshot of its build is stored is unknown, and without it another build cannot start the child: Error: the store blinked",
        { executionId: "child-1", tenantId: "default" },
      ],
    ]);
  });

  it("is nobody's to keep on an instance with no build", async () => {
    const parts = withBuild(
      { ownBuild: undefined, infrastructure: {} as never },
      { remoteChildren: {} as RemoteChildren },
    );

    await expect(
      parts.remoteChildren.keepSnapshot?.({} as QueuedChildExecution),
    ).resolves.toBeUndefined();
  });
});
