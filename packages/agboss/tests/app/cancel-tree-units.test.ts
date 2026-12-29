/**
 * #1356 (cancel shard) — the cancel of a thread and of a tree at rest on their own: the durable mark,
 * a paused tree's cancel under its lease and what became of a request that a holder moved on, the sweep of a
 * resting tree whose cancel died half way, and the checks `app.cancel` makes first.
 */
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cancelledPaused } from "../../src/app/cancel-paused.js";
import { cancelTransitionOf, isCancelMarked, isMarkedAlive } from "../../src/app/cancel-marks.js";
import { CANCEL_REQUEST_KEY, endedAtTake, endIfCancelled } from "../../src/app/cancel-requests.js";
import { InterruptKind } from "../../src/app/interrupt-requests.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { endRestingCancelled, RESTING } from "../../src/app/cancel-resting.js";
import { cancelThread } from "../../src/app/cancel-thread.js";
import { ExecutionStoppedError } from "../../src/app/lease-stopped.js";
import { ExecutionCancelledError, KeyTextRule } from "../../src/core/errors.js";
import { ExecutionOperation } from "../../src/core/observability.js";
import { LeaseTakeoverReason } from "../../src/infrastructure/execution-audit-log.repository.js";
import { openAmong } from "./support/open-roots.js";

const ended = vi.hoisted(() => ({ end: vi.fn() }));
vi.mock("../../src/app/ended-tree.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/ended-tree.js")>()),
  endedWithoutPass: (...args: unknown[]) => ended.end(...args) as unknown,
}));

const readable = vi.hoisted(() => ({ isUnreadable: vi.fn() }));
vi.mock("../../src/app/checkpoint-readable.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/checkpoint-readable.js")>()),
  isCheckpointUnreadable: (...args: unknown[]) => readable.isUnreadable(...args) as unknown,
}));

beforeEach(() => {
  readable.isUnreadable.mockReset();
  readable.isUnreadable.mockResolvedValue(false);
  ended.end.mockReset();
  // an end as cancelled or stopped has the tree's output
  ended.end.mockResolvedValue({ error: new Error("ended"), isEnded: true, output: {} });
});

/** The take a lease is asked for, as the cancel functions build it. */
interface TakeSeen {
  readonly reason: string;
  readonly isTakeover: boolean;
  readonly isOver: () => Promise<boolean>;
  readonly checkpointIdOf: () => Promise<string | undefined>;
}

/** The first call of a mock. */
const firstOf = <T>(calls: readonly T[]): T => {
  const [first] = calls;
  if (first === undefined) throw new Error("never called");
  return first;
};

const TREE = { tenantId: "acme", rootExecutionId: "run-1" };
const STATE = { runId: "run-1", threadId: "thread-1", tenantId: "acme", startedVersion: "5" };
const THREAD = { tenantId: "acme", threadId: "thread-1" };

const leaseOf = () => ({
  signal: new AbortController().signal,
  release: vi.fn(() => Promise.resolve()),
});

/** What the cancel functions read of their workflow's app. */
function partsOf(
  options: {
    marked?: boolean | Error;
    record?: unknown;
    recordFails?: boolean;
    found?: unknown[];
    pausePresent?: boolean;
    holds?: boolean;
  } = {},
) {
  const lease = leaseOf();
  const leases = {
    requestCancel: vi.fn(() => Promise.resolve(true)),
    isCancelRequested: vi.fn(() =>
      options.marked instanceof Error
        ? Promise.reject(options.marked)
        : Promise.resolve(options.marked ?? false),
    ),
    // both marks of the lease row in one read (#1341b)
    pauseOf: vi.fn(() => Promise.resolve({})),
    markedOf: vi.fn(() =>
      options.marked instanceof Error
        ? Promise.reject(options.marked)
        : Promise.resolve({ isCancelRequested: options.marked ?? false }),
    ),
    hold: vi.fn((_tree: unknown, _held: unknown, _take: TakeSeen) => Promise.resolve(lease)),
    tryHold: vi.fn((_tree: unknown, _take: TakeSeen) =>
      Promise.resolve(options.holds === false ? undefined : lease),
    ),
  };
  const trees = {
    saveIfAbsentInTree: vi.fn(() => Promise.resolve(true)),
    deleteAllInTree: vi.fn(() => Promise.resolve()),
    findByIdInTree: vi.fn(() => Promise.resolve(undefined)),
  };
  const turns = {
    findByTenantIdAndRunId: vi.fn(() =>
      options.recordFails === true
        ? Promise.reject(new Error("store down"))
        : Promise.resolve(options.record),
    ),
    byIds: vi.fn((): Promise<unknown[]> => Promise.resolve([{ status: RESTING }])),
    findOpenRootsByThread: vi.fn((): Promise<unknown[]> => Promise.resolve([])),
  };
  const found = [...(options.found ?? [])];
  const paused = {
    find: vi.fn(() => Promise.resolve(found.shift())),
    drop: vi.fn(() => Promise.resolve()),
  };
  const deps = {
    turns,
    config: { name: "bundle-a", version: "7" },
    ...(options.pausePresent === true
      ? {
          pause: {
            checkpointer: { getTuple: vi.fn(() => Promise.resolve({ checkpoint: { id: "c-1" } })) },
          },
        }
      : {}),
  };
  // a bound that never comes: these ends settle at once
  const clock = {
    now: () => new Date("2026-11-20T10:00:00.000Z"),
    sleep: () => new Promise<void>(() => undefined),
  };
  // the durable root queue (#1614) holds nothing here: no root waits to be withdrawn
  const rootQueue = {
    findOpenByThread: vi.fn(() => Promise.resolve([])),
    findByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(undefined)),
  };
  const parts = { deps, trees, leases, clock, paused, rootQueue } as never;
  return { parts, trees, leases, turns, lease, paused, deps };
}

describe("#1356: the cancel mark of a tree's lease", () => {
  it("is the lease row's, and a store error reads as none", async () => {
    expect(await isCancelMarked(partsOf({ marked: true }).leases as never, TREE)).toBe(true);
    expect(await isCancelMarked(partsOf({ marked: false }).leases as never, TREE)).toBe(false);
    expect(await isCancelMarked(partsOf({ marked: new Error("down") }).leases as never, TREE)).toBe(
      false,
    );
  });

  it("counts for a tree whose root is alive — running or resting — and for no other", async () => {
    const alive = (status: string, threadId = "thread-1") => ({ status, threadId });

    expect(
      await isMarkedAlive(partsOf({ marked: true, record: alive("running") }).parts, STATE),
    ).toBe(true);
    expect(
      await isMarkedAlive(partsOf({ marked: true, record: alive("paused") }).parts, STATE),
    ).toBe(true);
    expect(
      await isMarkedAlive(partsOf({ marked: true, record: alive("failed") }).parts, STATE),
    ).toBe(false);
    expect(await isMarkedAlive(partsOf({ marked: true, record: undefined }).parts, STATE)).toBe(
      false,
    );
    expect(
      await isMarkedAlive(partsOf({ marked: false, record: alive("running") }).parts, STATE),
    ).toBe(false);
  });

  it("#1238: a take fails closed — a mark that cannot be read, or a marked root whose record cannot be, rejects instead of reading as no cancel", async () => {
    await expect(
      isMarkedAlive(partsOf({ marked: new Error("down") }).parts, STATE),
    ).rejects.toThrow("down");
    await expect(
      isMarkedAlive(partsOf({ marked: true, recordFails: true }).parts, STATE),
    ).rejects.toThrow("store down");
  });
});

describe("#1238: a lease taken while the cancel mark cannot be read", () => {
  it("is released and rejects: the answer that brought the take is not taken", async () => {
    const markFails = partsOf({ marked: new Error("down") });
    await expect(endedAtTake(markFails.parts, STATE, markFails.lease as never)).rejects.toThrow(
      "down",
    );
    expect(markFails.lease.release).toHaveBeenCalledTimes(1);
    const recordFails = partsOf({ marked: true, recordFails: true });
    await expect(endedAtTake(recordFails.parts, STATE, recordFails.lease as never)).rejects.toThrow(
      "store down",
    );
    expect(recordFails.lease.release).toHaveBeenCalledTimes(1);
    expect(ended.end).not.toHaveBeenCalled();
  });

  it("still lets a take of a tree with no mark go on, its lease kept", async () => {
    const { parts, lease } = partsOf({ marked: false });
    expect(await endedAtTake(parts, STATE, lease as never)).toBeUndefined();
    expect(lease.release).not.toHaveBeenCalled();
  });

  it("the recovery sweep's look stays resilient: a read that fails is a later look", async () => {
    const swept = { ...STATE, turnId: "turn-1" };
    expect(await endIfCancelled(partsOf({ marked: new Error("down") }).parts, swept)).toBe(false);
    expect(await endIfCancelled(partsOf({ marked: true, recordFails: true }).parts, swept)).toBe(
      false,
    );
  });
});

describe("#1356: a resting tree whose cancel died half way", () => {
  const swept = { ...STATE, turnId: "turn-1" };

  it("with no mark nothing is taken", async () => {
    const { parts, leases } = partsOf({ marked: false });

    expect(await endRestingCancelled(parts, swept)).toBe(false);
    expect(leases.tryHold).not.toHaveBeenCalled();
  });

  it("with a mark it is ended as `app.cancel` ends it, under the lease taken only when free, released after", async () => {
    const { parts, leases, lease } = partsOf({ marked: true });

    expect(await endRestingCancelled(parts, swept)).toBe(true);

    expect(leases.hold).not.toHaveBeenCalled();
    const [tree, take] = firstOf(leases.tryHold.mock.calls);
    expect(tree).toStrictEqual(TREE);
    expect(take).toMatchObject({ reason: LeaseTakeoverReason.Cancelled, isTakeover: false });
    expect(ended.end.mock.calls[0]?.[1]).toBe(swept);
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("a lease held elsewhere is a later look: false, nothing ended", async () => {
    const { parts } = partsOf({ marked: true, holds: false });

    expect(await endRestingCancelled(parts, swept)).toBe(false);
    expect(ended.end).not.toHaveBeenCalled();
  });

  it("the lease is released when the end fails", async () => {
    const { parts, lease } = partsOf({ marked: true });
    ended.end.mockRejectedValue(new Error("undo failed"));

    await expect(endRestingCancelled(parts, swept)).rejects.toThrow("undo failed");
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("the take is over once the root's record no longer rests: moved, ended, or gone", async () => {
    const { parts, leases, turns } = partsOf({ marked: true });
    await endRestingCancelled(parts, swept);
    const [, take] = firstOf(leases.tryHold.mock.calls);

    turns.byIds.mockResolvedValue([{ status: RESTING }]);
    expect(await take.isOver()).toBe(false);
    turns.byIds.mockResolvedValue([{ status: "running" }]);
    expect(await take.isOver()).toBe(true);
    turns.byIds.mockResolvedValue([{ status: "failed" }]);
    expect(await take.isOver()).toBe(true);
    turns.byIds.mockResolvedValue([]);
    expect(await take.isOver()).toBe(true);
    expect(turns.byIds).toHaveBeenLastCalledWith(["turn-1"]);
  });

  it("reads the head checkpoint of the root's own thread when the application keeps pauses", async () => {
    const { parts, leases, deps } = partsOf({ marked: true, pausePresent: true });
    await endRestingCancelled(parts, swept);
    const [, take] = firstOf(leases.tryHold.mock.calls);

    expect(await take.checkpointIdOf()).toBe("c-1");
    expect(deps.pause?.checkpointer.getTuple).toHaveBeenCalledWith({
      configurable: { thread_id: "run-1", tenant_id: "acme" },
    });
  });
});

const pausedRun = (runId = "run-1", startedVersion: string | null = "5") => ({
  run: { runId, ...(startedVersion === null ? {} : { startedVersion }) },
});

describe("#1356: the cancel of a thread resting paused", () => {
  it("is false when the thread rests paused no more, with nothing written", async () => {
    const { parts, leases } = partsOf({ found: [undefined] });

    expect(await cancelledPaused(parts, THREAD)).toBe(false);
    expect(leases.requestCancel).not.toHaveBeenCalled();
  });

  it("writes the request first, then ends the run under the tree's lease with the cancel's reason, and releases", async () => {
    const { parts, leases, trees, lease } = partsOf({ found: [pausedRun(), pausedRun()] });

    expect(await cancelledPaused(parts, THREAD)).toBe(true);

    expect(leases.requestCancel).toHaveBeenCalledWith(
      TREE,
      expect.objectContaining({ toStatus: "cancelling", trigger: "cancel" }),
    );
    expect(trees.saveIfAbsentInTree).toHaveBeenCalledWith(TREE, CANCEL_REQUEST_KEY, {
      requestedAt: "2026-11-20T10:00:00.000Z",
      ownerId: null,
    });
    const [heldTree, noTake, take] = firstOf(leases.hold.mock.calls);
    expect(heldTree).toStrictEqual(TREE);
    expect(noTake).toBeUndefined();
    expect(take).toStrictEqual({ reason: LeaseTakeoverReason.Cancelled, isTakeover: false });
    const [, state, end] = ended.end.mock.calls[0] as [unknown, unknown, Record<string, unknown>];
    expect(state).toStrictEqual({ ...THREAD, runId: "run-1", startedVersion: "5" });
    expect(end.cause).toBeInstanceOf(ExecutionCancelledError);
    expect(end.cause).toHaveProperty("message", 'thread "thread-1" was cancelled while paused');
    expect(end.signal).toBe(lease.signal);
    expect(end.lease).toBe(lease);
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("reads the checkpoint of the run it cancels, as the run's own version: its tenant, thread, id and version", async () => {
    const { parts, deps } = partsOf({ found: [pausedRun("run-9"), pausedRun("run-9")] });

    await cancelledPaused(parts, THREAD, "run-9");

    expect(readable.isUnreadable).toHaveBeenCalledWith(deps, {
      tenantId: "acme",
      threadId: "thread-1",
      runId: "run-9",
      startedVersion: "5",
    });
  });

  it("a checkpoint no key opens refuses the cancel before anything is written, naming the run: HoldUndoBlocked", async () => {
    readable.isUnreadable.mockResolvedValue(true);
    const { parts, leases, trees } = partsOf({ found: [pausedRun("run-9"), pausedRun("run-9")] });

    await expect(cancelledPaused(parts, THREAD, "run-9")).rejects.toBeInstanceOf(
      ExecutionError.HoldUndoBlocked,
    );
    await expect(cancelledPaused(parts, THREAD, "run-9")).rejects.toThrow(
      "execution run-9 cannot be cancelled",
    );

    expect(leases.requestCancel).not.toHaveBeenCalled();
    expect(trees.saveIfAbsentInTree).not.toHaveBeenCalled();
    expect(leases.hold).not.toHaveBeenCalled();
  });

  it("a run with no version of its own is ended as the application's", async () => {
    const { parts } = partsOf({
      found: [pausedRun("run-1", null), pausedRun("run-1", null)],
    });

    await cancelledPaused(parts, THREAD);

    expect(ended.end.mock.calls[0]?.[1]).toMatchObject({ startedVersion: "7" });
  });

  it("an undo that failed rejects the cancel with it, the lease still released", async () => {
    const { parts, lease } = partsOf({ found: [pausedRun(), pausedRun()] });
    const failure = new ExecutionError.CompensationFailed({ failures: [] });
    ended.end.mockResolvedValue({ error: failure, isEnded: true });

    await expect(cancelledPaused(parts, THREAD)).rejects.toBe(failure);
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("a failing end releases the lease as well", async () => {
    const { parts, lease } = partsOf({ found: [pausedRun(), pausedRun()] });
    ended.end.mockRejectedValue(new Error("store down"));

    await expect(cancelledPaused(parts, THREAD)).rejects.toThrow("store down");
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("with a run id it cancels that run only, even while another run of the thread rests paused", async () => {
    const { parts, leases } = partsOf({ found: [pausedRun("run-9"), pausedRun("run-2")] });

    // the thread's paused run is run-2 by now: the one asked for was moved by its holder
    expect(await cancelledPaused(parts, THREAD, "run-1")).toBe(false);

    expect(leases.requestCancel).toHaveBeenCalledWith(
      { tenantId: "acme", rootExecutionId: "run-1" },
      expect.objectContaining({ toStatus: "cancelling", trigger: "cancel" }),
    );
    expect(ended.end).not.toHaveBeenCalled();
  });

  describe("a run a holder moved while the cancel waited for the lease", () => {
    const moved = (record: unknown) => {
      const made = partsOf({ found: [pausedRun(), undefined], record });
      return made;
    };

    it("ended as cancelled by its holder: the cancel did its job, and the keys of the tree are removed", async () => {
      const { parts, trees, turns } = moved({
        status: "cancelled",
        threadId: "thread-1",
        stopReason: 'thread "thread-1" was cancelled',
      });

      expect(await cancelledPaused(parts, THREAD)).toBe(true);
      expect(trees.deleteAllInTree).toHaveBeenCalledWith(TREE);
      expect(turns.findByTenantIdAndRunId).toHaveBeenCalledWith("acme", "run-1");
    });

    it("the stop reason the framework writes for a cancel counts as one", async () => {
      const { parts } = moved({
        status: "cancelled",
        threadId: "thread-1",
        stopReason: "the run was cancelled",
      });

      expect(await cancelledPaused(parts, THREAD)).toBe(true);
    });

    it("ended otherwise: the request is withdrawn with the tree's keys, and the cancel was too late", async () => {
      for (const record of [
        { status: "failed", threadId: "thread-1", stopReason: "a model failed" },
        { status: "finished", threadId: "thread-1", stopReason: 'thread "thread-1" was cancelled' },
      ]) {
        const { parts, trees } = moved(record);

        expect(await cancelledPaused(parts, THREAD)).toBe(false);
        expect(trees.deleteAllInTree).toHaveBeenCalledWith(TREE);
      }
    });

    it("moving still, or gone: nothing is removed, and the cancel is not done", async () => {
      for (const record of [
        { status: "running", threadId: "thread-1", stopReason: "" },
        { status: "paused", threadId: "thread-1", stopReason: "" },
        undefined,
      ]) {
        const { parts, trees } = moved(record);

        expect(await cancelledPaused(parts, THREAD)).toBe(false);
        expect(trees.deleteAllInTree).not.toHaveBeenCalled();
      }
    });
  });
});

describe("#1356: `app.cancel` of a thread", () => {
  const live = (running: boolean, trees: readonly unknown[] = []) => ({
    treesOf: vi.fn(() => trees),
    abort: vi.fn(() => running),
    moving: <T>(move: Promise<T>): Promise<T> => move,
  });

  function thread(
    options: {
      running?: boolean;
      trees?: readonly unknown[];
      found?: unknown[];
      known?: () => Promise<void>;
    } = {},
  ) {
    const made = partsOf({ found: options.found ?? [] });
    const requests: unknown[] = [];
    const known = vi.fn(options.known ?? (() => Promise.resolve()));
    const runs = live(options.running ?? false, options.trees);
    const parts = {
      ...(made.parts as object),
      live: runs,
      admit: vi.fn(async (request: unknown, checks: () => Promise<unknown>) => {
        requests.push(request);
        return checks();
      }),
      known,
    } as never;
    return { ...made, parts, requests, known, live: runs };
  }

  it("is admitted as a cancel of the thread, its tenant defaulted, after the thread is checked as the caller's", async () => {
    const { parts, requests, known } = thread({ running: true });

    await cancelThread(parts, "thread-1", { ownerId: "owner-1" });

    expect(requests).toEqual([
      { operation: ExecutionOperation.Cancel, tenantId: "default", threadId: "thread-1" },
    ]);
    expect(known).toHaveBeenCalledWith({
      tenantId: "default",
      threadId: "thread-1",
      ownerId: "owner-1",
    });
  });

  it("refuses a tenant id, a thread id and an owner id that are no key's text, before anything is asked", async () => {
    const bad = (threadId: string, options: { tenantId?: string; ownerId?: string }) =>
      cancelThread(thread({ running: true }).parts, threadId, options);

    await expect(bad("thread-1", { tenantId: "" })).rejects.toThrow(/tenantId/);
    await expect(bad("", {})).rejects.toBeInstanceOf(ExecutionError.InvalidThreadId);
    await expect(bad("", {})).rejects.toMatchObject({
      rule: KeyTextRule.Length,
      message: expect.stringContaining("Not a thread id (length)") as unknown,
    });
    await expect(bad("thread-1", { ownerId: "" })).rejects.toThrow(/CancelOptions[\s\S]*ownerId/);
  });

  it("a refused check asks nothing and cancels nothing", async () => {
    const { parts, paused } = thread({
      running: true,
      known: () => Promise.reject(new Error("not yours")),
    });

    await expect(cancelThread(parts, "thread-1", {})).rejects.toThrow("not yours");
    expect(paused.drop).not.toHaveBeenCalled();
  });

  it("marks every tree of the thread, then aborts the run here and drops its paused run", async () => {
    const trees = [TREE, { tenantId: "acme", rootExecutionId: "run-2" }];
    const { parts, leases, paused } = thread({ running: true, trees });

    expect(await cancelThread(parts, "thread-1", { tenantId: "acme" })).toEqual({
      cancelled: true,
      isUndoPending: true,
    });

    expect(leases.requestCancel.mock.calls).toEqual([
      [trees[0], expect.objectContaining({ toStatus: "cancelling", trigger: "cancel" })],
      [trees[1], expect.objectContaining({ toStatus: "cancelling", trigger: "cancel" })],
    ]);
    expect(paused.drop).toHaveBeenCalledWith(THREAD);
  });

  it("a run that does not run here but rests paused is cancelled as paused", async () => {
    const { parts, leases } = thread({ found: [pausedRun(), pausedRun()] });

    expect(await cancelThread(parts, "thread-1", { tenantId: "acme" })).toEqual({
      cancelled: true,
      isUndoPending: false,
    });
    expect(leases.requestCancel).toHaveBeenCalledWith(
      TREE,
      expect.objectContaining({ toStatus: "cancelling", trigger: "cancel" }),
    );
  });

  it("else its execution on another instance gets a request, as its owner's", async () => {
    const { parts, turns, trees } = thread({});
    turns.findOpenRootsByThread.mockResolvedValue(
      openAmong([
        {
          id: "t1",
          runId: "run-1",
          threadId: "thread-1",
          tenantId: "acme",
          workflow: "bundle-a",
          status: "running",
        },
      ]),
    );
    turns.byIds.mockResolvedValue([{ id: "t1", runId: "run-1", status: "running" }]);

    expect(await cancelThread(parts, "thread-1", { tenantId: "acme", ownerId: "owner-1" })).toEqual(
      { cancelled: true, isUndoPending: true },
    );
    expect(trees.saveIfAbsentInTree).toHaveBeenCalledWith(TREE, CANCEL_REQUEST_KEY, {
      requestedAt: "2026-11-20T10:00:00.000Z",
      ownerId: "owner-1",
    });
  });
  describe("#1552: bound to a hold", () => {
    const heldBy = { rootExecutionId: "run-1", holdEpoch: 4 };
    const OTHER = { tenantId: "acme", rootExecutionId: "run-2" };

    it("marks only the held root of the live trees, bound to its epoch, then aborts the run here", async () => {
      const { parts, leases, paused } = thread({ running: true, trees: [OTHER, TREE] });

      expect(await cancelThread(parts, "thread-1", { tenantId: "acme", heldBy })).toEqual({
        cancelled: true,
        isUndoPending: true,
      });
      expect(leases.requestCancel.mock.calls).toEqual([
        [TREE, expect.objectContaining({ toStatus: "cancelling" }), { expectedHoldEpoch: 4 }],
      ]);
      expect(paused.drop).toHaveBeenCalledWith(THREAD);
    });

    it("a refused bound mark of a live tree cancels nothing: no abort, no drop", async () => {
      const { parts, leases, paused, live: runs } = thread({ running: true, trees: [TREE] });
      leases.requestCancel.mockResolvedValue(false);

      expect(await cancelThread(parts, "thread-1", { tenantId: "acme", heldBy })).toEqual({
        cancelled: false,
        isUndoPending: false,
      });
      expect(runs.abort).not.toHaveBeenCalled();
      expect(paused.drop).not.toHaveBeenCalled();
    });

    it("a paused held root refused by the lease store is not taken under its lease and not ended", async () => {
      const { parts, leases, trees } = thread({ found: [pausedRun(), pausedRun()] });
      leases.requestCancel.mockResolvedValue(false);

      expect(await cancelledPaused(parts, THREAD, "run-1", { heldBy })).toBe(false);
      expect(leases.requestCancel).toHaveBeenCalledWith(TREE, expect.anything(), {
        expectedHoldEpoch: 4,
      });
      expect(leases.hold).not.toHaveBeenCalled();
      expect(trees.saveIfAbsentInTree).not.toHaveBeenCalled();
      expect(ended.end).not.toHaveBeenCalled();
    });

    it("a paused held root the lease store took is cancelled as paused", async () => {
      const { parts, leases } = thread({ found: [pausedRun(), pausedRun()] });

      expect(await cancelThread(parts, "thread-1", { tenantId: "acme", heldBy })).toEqual({
        cancelled: true,
        isUndoPending: false,
      });
      expect(leases.requestCancel).toHaveBeenCalledWith(TREE, expect.anything(), {
        expectedHoldEpoch: 4,
      });
      expect(leases.hold).toHaveBeenCalledTimes(1);
    });

    it("else the held root on another instance is asked bound, and a refusal is no cancel", async () => {
      const { parts, turns, leases } = thread({});
      turns.findOpenRootsByThread.mockResolvedValue(
        openAmong([
          {
            id: "t1",
            runId: "run-1",
            threadId: "thread-1",
            tenantId: "acme",
            workflow: "bundle-a",
            status: "running",
          },
        ]),
      );
      leases.requestCancel.mockResolvedValue(false);

      expect(await cancelThread(parts, "thread-1", { tenantId: "acme", heldBy })).toEqual({
        cancelled: false,
        isUndoPending: false,
      });
      expect(leases.requestCancel).toHaveBeenCalledWith(TREE, expect.anything(), {
        expectedHoldEpoch: 4,
      });
      expect(turns.byIds).not.toHaveBeenCalled();
    });
  });
});

describe("#1356: the history row of a cancel", () => {
  const thread = { tenantId: "acme", threadId: "thread-1" };

  it("is Cancelling, with the actor and the reason only when there are ones", () => {
    expect(cancelTransitionOf(thread, { ownerId: null })).toStrictEqual({
      tenantId: "acme",
      threadId: "thread-1",
      toStatus: "cancelling",
      trigger: "cancel",
    });
    expect(cancelTransitionOf(thread, { ownerId: "op", reason: "why" })).toStrictEqual({
      tenantId: "acme",
      threadId: "thread-1",
      toStatus: "cancelling",
      trigger: "cancel",
      actor: "op",
      reason: "why",
    });
  });
});

describe("#1356: the stop of a thread resting paused", () => {
  const stopOf = (over: Record<string, unknown> = {}) => ({
    ownerId: "op",
    reason: "why",
    kind: InterruptKind.Stop,
    mode: InterruptMode.AfterStep,
    ...over,
  });

  it("writes the stop's mark and key with its owner, reason and mode, and ends the run with the thread's stop while paused", async () => {
    const made = partsOf({ found: [pausedRun(), pausedRun()] });
    const requestStop = vi.fn(() => Promise.resolve(true));
    const markedOf = vi.fn(() => Promise.resolve({ isCancelRequested: false }));
    Object.assign(made.leases, { requestStop, markedOf });

    expect(await cancelledPaused(made.parts, THREAD, undefined, stopOf())).toBe(true);

    expect(requestStop).toHaveBeenCalledWith(TREE, "after-step", {
      tenantId: "acme",
      threadId: "thread-1",
      toStatus: "stopping",
      trigger: "stop",
      actor: "op",
      reason: "why",
    });
    expect(made.leases.requestCancel).not.toHaveBeenCalled();
    expect(made.trees.saveIfAbsentInTree).toHaveBeenCalledWith(TREE, CANCEL_REQUEST_KEY, {
      kind: "stop",
      requestedAt: "2026-11-20T10:00:00.000Z",
      ownerId: "op",
      mode: "after-step",
      reason: "why",
    });
    const [, , end] = ended.end.mock.calls[0] as [unknown, unknown, Record<string, unknown>];
    expect(end.cause).toBeInstanceOf(ExecutionStoppedError);
    expect(end.cause).toHaveProperty("message", 'thread "thread-1" was stopped while paused');
    expect(end.cause).toHaveProperty("details", { reason: "why" });
  });

  it("a cancel's command with a reason and an owner writes them on the cancel's mark and ends with the cancel's reason", async () => {
    const made = partsOf({ found: [pausedRun(), pausedRun()] });
    await cancelledPaused(made.parts, THREAD, undefined, { ownerId: "op", reason: "why" });
    expect(made.leases.requestCancel).toHaveBeenCalledWith(TREE, {
      tenantId: "acme",
      threadId: "thread-1",
      toStatus: "cancelling",
      trigger: "cancel",
      actor: "op",
      reason: "why",
    });
    expect(made.trees.saveIfAbsentInTree).toHaveBeenCalledWith(TREE, CANCEL_REQUEST_KEY, {
      requestedAt: "2026-11-20T10:00:00.000Z",
      ownerId: "op",
      reason: "why",
    });
    const [, , end] = ended.end.mock.calls[0] as [unknown, unknown, Record<string, unknown>];
    expect(end.cause).not.toBeInstanceOf(ExecutionStoppedError);
    expect(end.cause).toHaveProperty("details", { reason: "why" });
  });

  it("a stop whose tree a holder ended as stopped counts as done", async () => {
    const made = partsOf({
      found: [pausedRun(), undefined],
      record: { status: "stopped", threadId: "thread-1" },
    });
    Object.assign(made.leases, {
      requestStop: vi.fn(() => Promise.resolve(true)),
      markedOf: vi.fn(() => Promise.resolve({ isCancelRequested: false })),
    });
    expect(await cancelledPaused(made.parts, THREAD, undefined, stopOf())).toBe(true);
    expect(made.trees.deleteAllInTree).toHaveBeenCalledWith(TREE);
  });
});
