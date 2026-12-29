/**
 * #1356 (cancel shard) — a cancel request on its own (#360, #909, #1073, #1152): where it is read, what
 * the holder's watch does with it, how a tree that has one is ended — at a take, at rest, by the
 * sweep, from another instance — and what each of those hands the end.
 */
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CANCEL_REQUEST_KEY,
  endCancelled,
  endedAtTake,
  endIfCancelled,
  endedAnew,
  endIfCancelledAtRest,
  isCancelRequested,
  isEndedAtTakeover,
  writeCancelRequest,
} from "../../src/app/cancel-requests.js";
import { InterruptKind } from "../../src/app/interrupt-requests.js";
import { cancelWatchOf, watchedBy } from "../../src/app/cancel-watch.js";
import { remoteCancel } from "../../src/app/cancel-remote.js";
import { WITHOUT_RECOVERY_KEY } from "../../src/app/tree-ends.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { CheckpointUnsealError, UnsealReason } from "../../src/core/unseal-error.js";
import { CallOutcomeUnknownError } from "../../src/flow/runtime/hold-errors.js";
import { CancelBound } from "../../src/app/cancel-bound.js";
import { cancelledPaused } from "../../src/app/cancel-paused.js";
import { endRestingCancelled } from "../../src/app/cancel-resting.js";
import { UNDO_HELD_KEY } from "../../src/app/held-undo.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { LeaseTakeoverReason } from "../../src/infrastructure/execution-audit-log.repository.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { isFencedHolder } from "../../src/app/fenced-holder.js";
import { pausedErrorOf } from "../../src/app/paused-tree.js";
import { openAmong } from "./support/open-roots.js";

const ended = vi.hoisted(() => ({ end: vi.fn() }));
const origins = vi.hoisted(() => ({ read: vi.fn((state: object) => ({ ...state })) }));
vi.mock("../../src/app/tree-origin.js", () => ({
  withTreeOrigin: (_deps: unknown, state: object) => Promise.resolve(origins.read(state)),
}));

vi.mock("../../src/app/ended-tree.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/ended-tree.js")>()),
  endedWithoutPass: (...args: unknown[]) => ended.end(...args) as unknown,
}));

beforeEach(() => {
  ended.end.mockReset();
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

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const STATE = { runId: "root-1", threadId: "thread-1", tenantId: "acme", startedVersion: "1" };

/** An execution tree store that holds the `keys` of the tree. */
const treesHolding = (keys: readonly string[], failing: readonly string[] = []) => ({
  findByIdInTree: vi.fn((_tree: unknown, key: string) => {
    if (failing.includes(key)) return Promise.reject(new Error("store down"));
    return Promise.resolve(keys.includes(key) ? { key } : undefined);
  }),
  saveIfAbsentInTree: vi.fn(() => Promise.resolve(true)),
  deleteAllInTree: vi.fn(() => Promise.resolve()),
});

const leaseOf = (token = 3) => ({
  token,
  signal: new AbortController().signal,
  release: vi.fn(() => Promise.resolve()),
  afterEachRenewal: vi.fn(),
  whenCancelFound: vi.fn(),
});

/** What the cancel functions read of their workflow's app. */
function partsOf(
  options: {
    keys?: readonly string[];
    marked?: boolean;
    record?: { status: string; threadId: string } | undefined;
    holds?: boolean;
    /** The tree's fence row (#1341c, #1694): no `fencedThroughToken` by default. */
    fence?: { fencedThroughToken?: number };
  } = {},
) {
  const trees = treesHolding(options.keys ?? []);
  const lease = leaseOf();
  const leases = {
    requestCancel: vi.fn(() => Promise.resolve(true)),
    isCancelRequested: vi.fn(() => Promise.resolve(options.marked ?? false)),
    // both marks of the lease row in one read (#1341b): the cancel mark, no stop
    markedOf: vi.fn(() => Promise.resolve({ isCancelRequested: options.marked ?? false })),
    pauseOf: vi.fn(() => Promise.resolve(options.fence ?? {})),
    hold: vi.fn((_tree: unknown, _held: unknown, _take: TakeSeen) => Promise.resolve(lease)),
    tryHold: vi.fn((_tree: unknown, _take: TakeSeen) =>
      Promise.resolve(options.holds === false ? undefined : lease),
    ),
  };
  const turns = {
    findByTenantIdAndRunId: vi.fn(() => Promise.resolve(options.record)),
    findOpenRootsByThread: vi.fn((): Promise<unknown[]> => Promise.resolve([])),
    byIds: vi.fn((): Promise<unknown[]> => Promise.resolve([])),
  };
  const clock = { now: () => new Date("2026-11-20T10:00:00.000Z") };
  const deps = { turns, config: { name: "bundle-a", version: "7" } };
  const parts = { deps, trees, leases, clock, paused: {} } as never;
  return { parts, trees, leases, turns, lease, deps };
}

describe("#1356: where a cancel request is read", () => {
  it("is the key of the tree, and a store error reads as none", async () => {
    expect(await isCancelRequested(treesHolding([CANCEL_REQUEST_KEY]) as never, TREE)).toBe(true);
    expect(await isCancelRequested(treesHolding([]) as never, TREE)).toBe(false);
    expect(await isCancelRequested(treesHolding([], [CANCEL_REQUEST_KEY]) as never, TREE)).toBe(
      false,
    );
  });

  it("a tree ends at a take for a request, or for a run no recovery continues, once each is asked", async () => {
    const withBoth = treesHolding([CANCEL_REQUEST_KEY, WITHOUT_RECOVERY_KEY]);

    expect(await isEndedAtTakeover(withBoth as never, TREE)).toBe(true);
    expect(withBoth.findByIdInTree).toHaveBeenCalledTimes(1);
    expect(await isEndedAtTakeover(treesHolding([WITHOUT_RECOVERY_KEY]) as never, TREE)).toBe(true);
    expect(await isEndedAtTakeover(treesHolding([]) as never, TREE)).toBe(false);
  });

  it("a store error reads as neither", async () => {
    expect(
      await isEndedAtTakeover(
        treesHolding([WITHOUT_RECOVERY_KEY], [CANCEL_REQUEST_KEY]) as never,
        TREE,
      ),
    ).toBe(true);
    expect(
      await isEndedAtTakeover(
        treesHolding([], [CANCEL_REQUEST_KEY, WITHOUT_RECOVERY_KEY]) as never,
        TREE,
      ),
    ).toBe(false);
  });
});

describe("#1356: writing a request", () => {
  it("marks the lease first, then writes the tree key, the request as given", async () => {
    const { parts, leases, trees } = partsOf();
    const order: string[] = [];
    leases.requestCancel.mockImplementation(() => {
      order.push("mark");
      return Promise.resolve(true);
    });
    trees.saveIfAbsentInTree.mockImplementation(() => {
      order.push("key");
      return Promise.resolve(true);
    });
    const request = { requestedAt: "2026-11-20T10:00:00.000Z", ownerId: null };

    await writeCancelRequest(parts, TREE, request);

    expect(order).toEqual(["mark", "key"]);
    expect(leases.requestCancel).toHaveBeenCalledWith(TREE, undefined);
    expect(trees.saveIfAbsentInTree).toHaveBeenCalledWith(TREE, CANCEL_REQUEST_KEY, request);
  });
});

describe("#1356: the holder's watch", () => {
  it("starts live, and a check that finds the request aborts it with the thread's cancel", async () => {
    const watch = cancelWatchOf(treesHolding([CANCEL_REQUEST_KEY]) as never, STATE);

    expect(watch.signal.aborted).toBe(false);
    expect(await watch.isRequested()).toBe(true);
    await watch.check();

    expect(watch.signal.aborted).toBe(true);
    expect(watch.signal.reason).toBeInstanceOf(ExecutionCancelledError);
    expect(watch.signal.reason).toHaveProperty("message", 'thread "thread-1" was cancelled');
  });

  it("a check that finds none aborts nothing, and one after the abort asks nothing more", async () => {
    const none = cancelWatchOf(treesHolding([]) as never, STATE);
    await none.check();
    expect(none.signal.aborted).toBe(false);
    expect(await none.isRequested()).toBe(false);

    const trees = treesHolding([CANCEL_REQUEST_KEY]);
    const watch = cancelWatchOf(trees as never, STATE);
    await watch.check();
    await watch.check();
    expect(trees.findByIdInTree).toHaveBeenCalledTimes(1);
  });

  it("is aborted at once by a write the cancel refused, with the thread's cancel as its reason", () => {
    const watch = cancelWatchOf(treesHolding([]) as never, STATE);

    watch.abortNow();
    watch.abortNow();

    expect(watch.signal.aborted).toBe(true);
    expect(watch.signal.reason).toBeInstanceOf(ExecutionCancelledError);
    expect(watch.signal.reason).toHaveProperty("message", 'thread "thread-1" was cancelled');
  });

  it("is started on a lease: its check after every renewal, its abort when a refusal is told", () => {
    const lease = leaseOf();
    const watch = cancelWatchOf(treesHolding([]) as never, STATE);

    watchedBy(lease as never, watch);

    expect(lease.afterEachRenewal).toHaveBeenCalledWith(watch.check);
    expect(lease.whenCancelFound).toHaveBeenCalledWith(expect.any(Function));
    // a refusal told to the lease aborts the watch's signal (#909)
    const [listener] = lease.whenCancelFound.mock.calls[0] ?? [];
    (listener as (cause: Error) => void)(new Error("refused"));
    expect(watch.signal.aborted).toBe(true);
  });
});

describe("#1356: a cancelled tree's end", () => {
  it("is asked of the tree's end with the thread's cancel, the lease's signal, and its undo when there is one", async () => {
    const { parts, lease } = partsOf();
    const error = new Error("ended");
    ended.end.mockResolvedValue({ error, isEnded: true });
    const undo = { compensations: [] };

    expect(await endCancelled(parts, STATE, lease as never)).toBe(error);
    expect(await endCancelled(parts, STATE, lease as never, undo)).toBe(error);

    const [first, second] = ended.end.mock.calls as [unknown, unknown, Record<string, unknown>][];
    expect(first?.[2]).toStrictEqual({
      cause: expect.objectContaining({ message: 'thread "thread-1" was cancelled' }),
      signal: lease.signal,
      lease,
    });
    expect(first?.[1]).toBe(STATE);
    expect(second?.[2]).toStrictEqual({
      cause: expect.any(ExecutionCancelledError),
      signal: lease.signal,
      lease,
      undo,
    });
  });

  it("a lease just taken ends a tree with a request and is released after it, whatever came of the end", async () => {
    const { parts, lease } = partsOf({ keys: [CANCEL_REQUEST_KEY] });
    const error = new Error("ended");
    ended.end.mockResolvedValueOnce({ error, isEnded: true });

    expect(await endedAtTake(parts, STATE, lease as never)).toBe(error);
    expect(lease.release).toHaveBeenCalledTimes(1);

    const failing = partsOf({ keys: [CANCEL_REQUEST_KEY] });
    ended.end.mockRejectedValueOnce(new Error("undo failed"));
    await expect(endedAtTake(failing.parts, STATE, failing.lease as never)).rejects.toThrow(
      "undo failed",
    );
    expect(failing.lease.release).toHaveBeenCalledTimes(1);
  });

  it("a mark on a tree whose root is alive ends it too; on one that is over, or none, it does not", async () => {
    for (const [record, isEnded] of [
      [{ status: "running", threadId: "thread-1" }, true],
      [{ status: "paused", threadId: "thread-1" }, true],
      [{ status: "finished", threadId: "thread-1" }, false],
      [{ status: "running", threadId: "another-thread" }, false],
      [undefined, false],
    ] as const) {
      const { parts, lease } = partsOf({ marked: true, record });
      ended.end.mockResolvedValueOnce({ error: new Error("ended"), isEnded: true });

      const result = await endedAtTake(parts, STATE, lease as never);

      expect(result !== undefined).toBe(isEnded);
      expect(lease.release).toHaveBeenCalledTimes(isEnded ? 1 : 0);
    }
  });

  it("neither a request nor a mark leaves the tree and the lease as they are", async () => {
    const { parts, lease } = partsOf();

    expect(await endedAtTake(parts, STATE, lease as never)).toBeUndefined();
    expect(lease.release).not.toHaveBeenCalled();
  });
});

describe("#1356: a tree about to rest", () => {
  const result = (status: ExecutionStatus) => ({ status }) as never;

  it("with a request it is ended, and the moving call rejects with what ended it", async () => {
    const { parts, lease } = partsOf();
    const error = new Error("ended");
    ended.end.mockResolvedValueOnce({ error, isEnded: true });
    const undo = { compensations: [] };
    const watch = { isRequested: vi.fn(() => Promise.resolve(true)) } as never;

    await expect(
      endIfCancelledAtRest(parts, STATE, {
        result: result(ExecutionStatus.Paused),
        watch,
        lease: lease as never,
        undo,
      }),
    ).rejects.toBe(error);
    expect(ended.end.mock.calls.at(-1)?.[2]).toMatchObject({ undo });
  });

  it("without one, or when it did not pause, nothing is ended and the request is not even read", async () => {
    const { parts, lease } = partsOf();
    const isRequested = vi.fn(() => Promise.resolve(true));
    const watch = { isRequested } as never;
    const before = ended.end.mock.calls.length;

    await endIfCancelledAtRest(parts, STATE, {
      result: result(ExecutionStatus.Finished),
      watch,
      lease: lease as never,
      undo: { compensations: [] },
    });
    await endIfCancelledAtRest(parts, STATE, {
      result: result(ExecutionStatus.Paused),
      watch: { isRequested: () => Promise.resolve(false) } as never,
      lease: lease as never,
      undo: { compensations: [] },
    });

    expect(isRequested).not.toHaveBeenCalled();
    expect(ended.end.mock.calls).toHaveLength(before);
  });
});

describe("#1356: the sweep of a root with a request", () => {
  const swept = { ...STATE, turnId: "turn-1" };

  it("ends it under a lease taken only when free, as a takeover that is over once its record ended", async () => {
    const { parts, leases, lease, turns } = partsOf({ keys: [CANCEL_REQUEST_KEY] });
    ended.end.mockResolvedValueOnce({ error: new Error("ended"), isEnded: true });
    turns.byIds.mockResolvedValue([{ status: "failed" }]);
    origins.read.mockReturnValueOnce({ ...swept, origin: "mesh" });

    expect(await endIfCancelled(parts, swept)).toBe(true);
    // the origin its events carry is read once the lease is held (#1614)
    expect(origins.read).toHaveBeenCalledAfter(leases.tryHold);
    expect(ended.end.mock.calls.at(-1)?.[1]).toMatchObject({ origin: "mesh" });

    expect(leases.hold).not.toHaveBeenCalled();
    const [tree, take] = firstOf(leases.tryHold.mock.calls);
    expect(tree).toStrictEqual(TREE);
    expect(take).toMatchObject({ reason: LeaseTakeoverReason.Cancelled, isTakeover: true });
    expect(await take.isOver()).toBe(true);
    expect(turns.byIds).toHaveBeenCalledWith(["turn-1"]);
    turns.byIds.mockResolvedValue([{ status: "running" }]);
    expect(await take.isOver()).toBe(false);
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("a stop goes on without the origin of a checkpoint that cannot be read; a cancel, whose undo needs it, rejects", async () => {
    const damaged = new Error("the checkpoint row is damaged");
    const { parts, trees, lease } = partsOf({ keys: [CANCEL_REQUEST_KEY] });
    trees.findByIdInTree.mockImplementation((_tree, key) =>
      Promise.resolve(key === CANCEL_REQUEST_KEY ? { key, kind: InterruptKind.Stop } : undefined),
    );
    ended.end.mockResolvedValueOnce({ error: new Error("stopped"), isEnded: true });
    origins.read.mockImplementationOnce(() => {
      throw damaged;
    });

    expect(await endIfCancelled(parts, swept)).toBe(true);
    expect(ended.end).toHaveBeenCalledTimes(1);
    expect(ended.end.mock.calls[0]?.[1]).toBe(swept);
    expect(lease.release).toHaveBeenCalledTimes(1);

    const cancelled = partsOf({ keys: [CANCEL_REQUEST_KEY] });
    origins.read.mockImplementationOnce(() => {
      throw damaged;
    });
    await expect(endIfCancelled(cancelled.parts, swept)).rejects.toBe(damaged);
    expect(ended.end).toHaveBeenCalledTimes(1);
    expect(cancelled.lease.release).toHaveBeenCalledTimes(1);
  });

  it("it had a request even when its lease was not free: a holder ends it", async () => {
    const { parts } = partsOf({ keys: [CANCEL_REQUEST_KEY], holds: false });
    origins.read.mockClear();

    expect(await endIfCancelled(parts, swept)).toBe(true);
    expect(origins.read).not.toHaveBeenCalled();
  });

  it("with none, nothing is taken", async () => {
    const { parts, leases } = partsOf();

    expect(await endIfCancelled(parts, swept)).toBe(false);
    expect(leases.tryHold).not.toHaveBeenCalled();
    expect(leases.hold).not.toHaveBeenCalled();
  });
});

describe("#1356: a cancel of a thread that runs on another instance", () => {
  const turn = (fields: Record<string, unknown>) => ({
    id: "turn-1",
    runId: "root-1",
    threadId: "thread-1",
    tenantId: "acme",
    workflow: "bundle-a",
    status: "running",
    configVersion: "3",
    ...fields,
  });
  const thread = { tenantId: "acme", threadId: "thread-1" };

  it("writes a request for each running root of this application that has an id, as made now, by its owner", async () => {
    const { parts, turns, leases, trees } = partsOf();
    turns.findOpenRootsByThread.mockResolvedValue(
      openAmong([
        turn({ id: "t1", runId: "root-1" }),
        turn({ id: "t2", runId: "root-2", status: "failed" }),
        turn({ id: "t3", runId: "root-3", workflow: "bundle-b" }),
        turn({ id: "t4", runId: null }),
      ]),
    );
    turns.byIds.mockResolvedValue([turn({ id: "t1" })]);

    expect(await remoteCancel(parts, thread, { ownerId: "owner-1" })).toBe(true);

    expect(turns.findOpenRootsByThread).toHaveBeenCalledWith("acme", "thread-1");
    expect(leases.requestCancel.mock.calls).toEqual([
      [
        { tenantId: "acme", rootExecutionId: "root-1" },
        expect.objectContaining({ toStatus: "cancelling", trigger: "cancel" }),
      ],
    ]);
    expect(trees.saveIfAbsentInTree).toHaveBeenCalledWith(
      { tenantId: "acme", rootExecutionId: "root-1" },
      CANCEL_REQUEST_KEY,
      { requestedAt: "2026-11-20T10:00:00.000Z", ownerId: "owner-1" },
    );
    expect(turns.byIds).toHaveBeenCalledWith(["t1"]);
  });

  it("an owner that is none is written as null; with no running root nothing is written or read", async () => {
    const { parts, turns, trees } = partsOf();
    turns.findOpenRootsByThread.mockResolvedValue(openAmong([turn({})]));
    turns.byIds.mockResolvedValue([]);

    expect(await remoteCancel(parts, thread, {})).toBe(false);
    expect(trees.saveIfAbsentInTree).toHaveBeenCalledWith(expect.anything(), CANCEL_REQUEST_KEY, {
      requestedAt: "2026-11-20T10:00:00.000Z",
      ownerId: null,
    });

    const quiet = partsOf();
    quiet.turns.findOpenRootsByThread.mockResolvedValue(openAmong([turn({ status: "finished" })]));
    expect(await remoteCancel(quiet.parts, thread, {})).toBe(false);
    expect(quiet.turns.byIds).not.toHaveBeenCalled();
    expect(quiet.trees.saveIfAbsentInTree).not.toHaveBeenCalled();
  });

  it("a root still running after the request counts as cancelled: its holder stops within a renewal", async () => {
    const { parts, turns, leases } = partsOf();
    turns.findOpenRootsByThread.mockResolvedValue(openAmong([turn({})]));
    turns.byIds.mockResolvedValue([turn({})]);

    expect(await remoteCancel(parts, thread, {})).toBe(true);
    expect(leases.hold).not.toHaveBeenCalled();
  });

  it("a root that rests meanwhile is ended here, waiting for its lease, as its record's version", async () => {
    const { parts, turns, leases, lease } = partsOf();
    turns.findOpenRootsByThread.mockResolvedValue(openAmong([turn({})]));
    turns.byIds.mockResolvedValue([turn({ status: "paused" })]);
    // an end as cancelled has the tree's cancelled output
    ended.end.mockResolvedValueOnce({ error: new Error("ended"), isEnded: true, output: {} });

    expect(await remoteCancel(parts, thread, {})).toBe(true);

    expect(leases.tryHold).not.toHaveBeenCalled();
    const [tree, noTake, take] = firstOf(leases.hold.mock.calls);
    expect(tree).toStrictEqual({ tenantId: "acme", rootExecutionId: "root-1" });
    expect(noTake).toBeUndefined();
    expect(take).toStrictEqual({
      reason: LeaseTakeoverReason.Cancelled,
      isTakeover: false,
      isReading: true,
    });
    expect(ended.end.mock.calls.at(-1)?.[1]).toStrictEqual({
      runId: "root-1",
      threadId: "thread-1",
      tenantId: "acme",
      startedVersion: "3",
    });
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("a record with no config version is read as the application's", async () => {
    const { parts, turns } = partsOf();
    turns.findOpenRootsByThread.mockResolvedValue(openAmong([turn({})]));
    turns.byIds.mockResolvedValue([turn({ status: "paused", configVersion: undefined })]);
    ended.end.mockResolvedValueOnce({ error: new Error("ended"), isEnded: true });

    await remoteCancel(parts, thread, {});

    expect(ended.end.mock.calls.at(-1)?.[1]).toMatchObject({ startedVersion: "7" });
  });

  it("a root that rests but whose lease is not free is not cancelled here; an undo that failed rejects", async () => {
    const busy = partsOf({ holds: true });
    busy.turns.findOpenRootsByThread.mockResolvedValue(openAmong([turn({})]));
    busy.turns.byIds.mockResolvedValue([turn({ status: "paused" })]);
    busy.leases.hold.mockResolvedValue(undefined as never);
    expect(await remoteCancel(busy.parts, thread, {})).toBe(false);

    const failing = partsOf();
    failing.turns.findOpenRootsByThread.mockResolvedValue(openAmong([turn({})]));
    failing.turns.byIds.mockResolvedValue([turn({ status: "paused" })]);
    const failure = new ExecutionError.CompensationFailed({ failures: [] });
    ended.end.mockResolvedValueOnce({ error: failure, isEnded: true });
    await expect(remoteCancel(failing.parts, thread, {})).rejects.toBe(failure);
  });

  it("a root that ended between the request and now is not cancelled; its keys go with the request", async () => {
    const { parts, turns, trees } = partsOf();
    turns.findOpenRootsByThread.mockResolvedValue(openAmong([turn({})]));
    turns.byIds.mockResolvedValue([turn({ status: "finished" })]);

    expect(await remoteCancel(parts, thread, {})).toBe(false);
    expect(trees.deleteAllInTree).toHaveBeenCalledWith({
      tenantId: "acme",
      rootExecutionId: "root-1",
    });
  });

  it("a root with no id (its record not written yet) is not found", async () => {
    const { parts, turns, trees } = partsOf();
    turns.findOpenRootsByThread.mockResolvedValue(openAmong([turn({ runId: null })]));
    turns.byIds.mockResolvedValue([turn({ runId: null })]);

    expect(await remoteCancel(parts, thread, {})).toBe(false);
    expect(trees.saveIfAbsentInTree).not.toHaveBeenCalled();
    expect(trees.deleteAllInTree).not.toHaveBeenCalled();
  });
});

describe("#1552: a cancel request bound to a hold", () => {
  const BOUND = { expectedHoldEpoch: 3 };
  const turn = (fields: Record<string, unknown>) => ({
    id: "turn-1",
    runId: "root-1",
    threadId: "thread-1",
    tenantId: "acme",
    workflow: "bundle-a",
    status: "running",
    configVersion: "3",
    ...fields,
  });
  const thread = { tenantId: "acme", threadId: "thread-1" };
  const heldBy = { rootExecutionId: "root-2", holdEpoch: 3 };

  it("asks the lease store with the bound and writes the tree key once it took it: true", async () => {
    const { parts, leases, trees } = partsOf();

    expect(
      await writeCancelRequest(
        parts,
        TREE,
        { requestedAt: "now", ownerId: null, threadId: "thread-1" },
        BOUND,
      ),
    ).toBe(true);

    expect(leases.requestCancel).toHaveBeenCalledWith(
      TREE,
      expect.objectContaining({ toStatus: "cancelling" }),
      BOUND,
    );
    expect(trees.saveIfAbsentInTree).toHaveBeenCalledWith(
      TREE,
      CANCEL_REQUEST_KEY,
      expect.objectContaining({ requestedAt: "now" }),
    );
  });

  it("refused by the lease store (the hold moved on), it writes no tree key and answers false", async () => {
    const { parts, leases, trees } = partsOf();
    leases.requestCancel.mockResolvedValue(false);

    expect(
      await writeCancelRequest(parts, TREE, { requestedAt: "now", ownerId: null }, BOUND),
    ).toBe(false);
    expect(trees.saveIfAbsentInTree).not.toHaveBeenCalled();
  });

  it("unbound, the mark is asked with two arguments and its answer is not read: the key is written", async () => {
    const { parts, leases, trees } = partsOf();
    leases.requestCancel.mockResolvedValue(false);

    expect(await writeCancelRequest(parts, TREE, { requestedAt: "now", ownerId: null })).toBe(true);
    expect(leases.requestCancel.mock.calls).toEqual([[TREE, undefined]]);
    expect(trees.saveIfAbsentInTree).toHaveBeenCalledTimes(1);
  });

  it("from another instance asks only the held root, bound to its epoch, and reads only it again", async () => {
    const { parts, turns, leases } = partsOf();
    turns.findOpenRootsByThread.mockResolvedValue(
      openAmong([turn({ id: "t1", runId: "root-1" }), turn({ id: "t2", runId: "root-2" })]),
    );
    turns.byIds.mockResolvedValue([turn({ id: "t2", runId: "root-2" })]);

    expect(await remoteCancel(parts, thread, { ownerId: "ops", reason: "stuck", heldBy })).toBe(
      true,
    );

    expect(leases.requestCancel.mock.calls).toEqual([
      [{ tenantId: "acme", rootExecutionId: "root-2" }, expect.anything(), BOUND],
    ]);
    expect(turns.byIds).toHaveBeenCalledWith(["t2"]);
  });

  it("from another instance, a refused bound mark asks nothing more: not cancelled, nothing read again", async () => {
    const { parts, turns, leases, trees } = partsOf();
    turns.findOpenRootsByThread.mockResolvedValue(openAmong([turn({ id: "t2", runId: "root-2" })]));
    leases.requestCancel.mockResolvedValue(false);

    expect(await remoteCancel(parts, thread, { ownerId: "ops", heldBy })).toBe(false);
    expect(trees.saveIfAbsentInTree).not.toHaveBeenCalled();
    expect(turns.byIds).not.toHaveBeenCalled();
  });

  it("from another instance, a held root that does not run asks nothing", async () => {
    const { parts, turns, leases } = partsOf();
    turns.findOpenRootsByThread.mockResolvedValue(openAmong([turn({ id: "t1", runId: "root-1" })]));

    expect(await remoteCancel(parts, thread, { ownerId: "ops", heldBy })).toBe(false);
    expect(leases.requestCancel).not.toHaveBeenCalled();
    expect(turns.byIds).not.toHaveBeenCalled();
  });
});

describe("#1694: a holder whose token a pause or a hold fenced", () => {
  it("#1694 is fenced at or under the fence, not above it nor without one; a fence that cannot be read is the caller's answer", async () => {
    const fencedAt = (fencedThroughToken?: number) =>
      ({ pauseOf: () => Promise.resolve({ fencedThroughToken }) }) as never;

    for (const unknown of [true, false]) {
      expect(await isFencedHolder(fencedAt(3), TREE, 3, unknown)).toBe(true);
      expect(await isFencedHolder(fencedAt(4), TREE, 3, unknown)).toBe(true);
      expect(await isFencedHolder(fencedAt(2), TREE, 3, unknown)).toBe(false);
      expect(await isFencedHolder(fencedAt(undefined), TREE, 3, unknown)).toBe(false);
      expect(await isFencedHolder(fencedAt(0), TREE, 0, unknown)).toBe(true);
      const failing = { pauseOf: () => Promise.reject(new Error("store down")) } as never;
      expect(await isFencedHolder(failing, TREE, 3, unknown)).toBe(unknown);
      const unread = { pauseOf: vi.fn(() => Promise.resolve({ fencedThroughToken: 9 })) };
      expect(await isFencedHolder(unread as never, TREE, undefined, unknown)).toBe(unknown);
      expect(unread.pauseOf).not.toHaveBeenCalled();
    }
  });

  it("#1694 at rest a fence that cannot be read counts as fenced: the tree is ended on a lease taken anew", async () => {
    const { parts, leases, lease } = partsOf();
    leases.pauseOf.mockRejectedValue(new Error("store down"));
    const parking = leaseOf(1);
    ended.end.mockResolvedValueOnce({ error: new Error("ended"), isEnded: true });

    await expect(
      endIfCancelledAtRest(parts, STATE, {
        result: { status: ExecutionStatus.Paused } as never,
        watch: { isRequested: () => Promise.resolve(true) } as never,
        lease: parking as never,
        undo: { compensations: [] },
      }),
    ).rejects.toThrow("ended");
    expect(parking.release).toHaveBeenCalledOnce();
    const [, , end] = ended.end.mock.calls.at(-1) as [unknown, unknown, Record<string, unknown>];
    expect(end.lease).toBe(lease);
  });

  it("#1694 at rest with a request: its own lease released, the tree ended on a lease taken anew, its undo kept", async () => {
    const { parts, leases, lease } = partsOf({ fence: { fencedThroughToken: 3 } });
    const parking = leaseOf(3);
    const order: string[] = [];
    parking.release.mockImplementation(() => {
      order.push("released");
      return Promise.resolve();
    });
    leases.hold.mockImplementation(() => {
      order.push("taken");
      return Promise.resolve(lease);
    });
    const output = { status: ExecutionStatus.Cancelled };
    ended.end.mockResolvedValueOnce({ error: new Error("cancelled"), isEnded: true, output });
    const undo = { compensations: [] };

    const done = await endIfCancelledAtRest(parts, STATE, {
      result: { status: ExecutionStatus.Paused } as never,
      watch: { isRequested: () => Promise.resolve(true) } as never,
      lease: parking as never,
      undo,
    });

    expect(done).toBe(output);
    expect(order).toEqual(["released", "taken"]);
    expect(leases.pauseOf).toHaveBeenCalledWith(TREE);
    const [, , take] = firstOf(leases.hold.mock.calls);
    expect(take).toStrictEqual({
      reason: LeaseTakeoverReason.Cancelled,
      isTakeover: false,
      isReading: true,
    });
    const [, , end] = ended.end.mock.calls.at(-1) as [unknown, unknown, Record<string, unknown>];
    expect(end.lease).toBe(lease);
    expect(end.undo).toBe(undo);
    expect(lease.release).toHaveBeenCalledOnce();
  });

  it("#1694 a holder above the fence ends the tree under its own lease, as before", async () => {
    const { parts, leases } = partsOf({ fence: { fencedThroughToken: 2 } });
    const holder = leaseOf(3);
    ended.end.mockResolvedValueOnce({ error: new Error("ended"), isEnded: true });

    await expect(
      endIfCancelledAtRest(parts, STATE, {
        result: { status: ExecutionStatus.Paused } as never,
        watch: { isRequested: () => Promise.resolve(true) } as never,
        lease: holder as never,
        undo: { compensations: [] },
      }),
    ).rejects.toThrow("ended");
    expect(holder.release).not.toHaveBeenCalled();
    expect(leases.hold).not.toHaveBeenCalled();
    const [, , end] = ended.end.mock.calls.at(-1) as [unknown, unknown, Record<string, unknown>];
    expect(end.lease).toBe(holder);
  });

  it("#1694 a waiting take that gives the parking holder no lease ends nothing: a hand-over", async () => {
    const { parts, leases } = partsOf();
    const parking = leaseOf(3);
    leases.hold.mockResolvedValue(undefined as never);
    const before = ended.end.mock.calls.length;

    const handedOver = await endedAnew(parts, STATE, parking as never).catch(
      (error: unknown) => error,
    );
    expect(handedOver).toBeInstanceOf(ExecutionLeaseLostError);
    expect(handedOver).toMatchObject({ rootExecutionId: "root-1" });
    expect(parking.release).toHaveBeenCalledOnce();
    expect(ended.end.mock.calls).toHaveLength(before);
  });
});

describe("#1694: the pause a fenced holder parks with", () => {
  it("#1694 carries what ended its run as its cause, and none when it was given none", () => {
    const cancel = new Error("cancelled");

    const parked = pausedErrorOf("thread-1", undefined, cancel);
    const plain = pausedErrorOf("thread-1");

    expect(parked.cause).toBe(cancel);
    expect(parked.message).toBe('thread "thread-1" was paused');
    expect(Object.hasOwn(plain, "cause")).toBe(false);
  });
});

describe("cancel-requests, cancel-paused, cancel-resting, and cancel-watch survivor edges", () => {
  it("endCancelled wraps interruptCauseOf errors in ExecutionLeaseLostError and forwards deferDropPause", async () => {
    const { parts, trees, lease } = partsOf();
    const readError = new Error("mark unreadable");
    trees.findByIdInTree.mockRejectedValueOnce(readError);

    await expect(endCancelled(parts, STATE, lease as never)).rejects.toMatchObject({
      name: "ExecutionLeaseLostError",
      rootExecutionId: "root-1",
      cause: readError,
    });

    ended.end.mockResolvedValueOnce({ error: new Error("ended"), isEnded: true });
    await endCancelled(parts, STATE, lease as never, undefined, undefined, true);
    const [, , end] = ended.end.mock.calls.at(-1) as [unknown, unknown, Record<string, unknown>];
    expect(end.deferDropPause).toBe(true);
  });

  it("endedAtTake ends trees that carry only WITHOUT_RECOVERY_KEY", async () => {
    const { parts, lease } = partsOf({ keys: [WITHOUT_RECOVERY_KEY] });
    const output = { status: ExecutionStatus.Cancelled };
    ended.end.mockResolvedValueOnce({ error: new Error("cancelled"), isEnded: true, output });

    expect(await endedAtTake(parts, STATE, lease as never)).toBe(output);
    expect(lease.release).toHaveBeenCalledOnce();
  });

  it("cancelledPaused handles pausedRunOf errors, bound pending returns, and undefined output", async () => {
    const unseal = new CheckpointUnsealError({
      reason: UnsealReason.KeyLost,
      subject: "a checkpoint value",
    });
    const plain = new Error("db offline");
    const base = partsOf({
      keys: [],
      record: { status: "paused", threadId: "thread-1" },
    });
    const findPaused = vi.fn().mockRejectedValueOnce(unseal);
    const pausedParts = {
      ...(base.parts as object),
      paused: { find: findPaused },
    } as never;

    await expect(
      cancelledPaused(pausedParts, { tenantId: "acme", threadId: "thread-1" }, "root-1"),
    ).rejects.toMatchObject({
      name: "ExecutionError.HoldUndoBlocked",
      message: expect.stringContaining("root-1"),
    });

    findPaused.mockRejectedValueOnce(unseal);
    await expect(
      cancelledPaused(pausedParts, { tenantId: "acme", threadId: "thread-1" }, "root-1", {
        kind: InterruptKind.Stop,
      }),
    ).rejects.toBe(unseal);

    findPaused.mockRejectedValueOnce(plain);
    await expect(
      cancelledPaused(pausedParts, { tenantId: "acme", threadId: "thread-1" }, "root-1"),
    ).rejects.toBe(plain);

    // undefined output from endedWithoutPass returns false
    const run = { runId: "root-1", threadId: "thread-1", tenantId: "acme", startedVersion: "1" };
    findPaused.mockResolvedValue({ run });
    const depsWithUndo = {
      ...(base.deps as object),
      checkpointer: { getTuple: () => Promise.resolve(undefined) },
    };
    const runParts = {
      ...(base.parts as object),
      deps: depsWithUndo,
      paused: { find: findPaused },
    } as never;
    ended.end.mockResolvedValueOnce({
      error: new Error("over"),
      isEnded: false,
      output: undefined,
    });
    expect(
      await cancelledPaused(runParts, { tenantId: "acme", threadId: "thread-1" }, "root-1"),
    ).toBe(false);

    // bound catching CallOutcomeUnknownError marks pending and returns true
    const bound = new CancelBound({
      clock: new VirtualClock(),
      live: { moving: <T>(p: Promise<T>) => p },
      deps: { compensation: undefined },
    });
    ended.end.mockRejectedValueOnce(
      new ExecutionError.HoldUndoBlocked({
        message: "held",
        cause: new CallOutcomeUnknownError([]),
      }),
    );
    expect(
      await cancelledPaused(runParts, { tenantId: "acme", threadId: "thread-1" }, "root-1", {
        bound,
      }),
    ).toBe(true);
    expect(bound.isPending).toBe(true);
  });

  it("endRestingCancelled skips held trees, sets isReading and isLook, and returns true on hand-over", async () => {
    const heldParts = partsOf({
      keys: [UNDO_HELD_KEY],
      marked: true,
      fence: { hold: { reason: "x" } } as never,
    });
    expect(await endRestingCancelled(heldParts.parts, { ...STATE, turnId: "t-1" })).toBe(false);
    expect(heldParts.leases.tryHold).not.toHaveBeenCalled();

    const active = partsOf({ marked: true });
    let seenIsLook: boolean | undefined;
    ended.end.mockImplementationOnce((p: { isLook?: boolean }) => {
      seenIsLook = p.isLook;
      return Promise.resolve({ error: new Error("ended"), isEnded: true });
    });
    expect(await endRestingCancelled(active.parts, { ...STATE, turnId: "t-1" })).toBe(true);
    expect(active.leases.tryHold.mock.calls[0]?.[1]).toMatchObject({ isReading: true });
    expect(seenIsLook).toBe(true);

    const handed = partsOf({ marked: true });
    ended.end.mockRejectedValueOnce(new ExecutionLeaseLostError({ rootExecutionId: "root-1" }));
    expect(await endRestingCancelled(handed.parts, { ...STATE, turnId: "t-1" })).toBe(true);
  });

  it("cancelWatchOf does not read marks as a request when markedOf fails on a yielded lease", async () => {
    const trees = treesHolding([]);
    const leases = {
      isCancelRequested: vi.fn(() => Promise.resolve(false)),
      stopOf: vi.fn(() => Promise.resolve(undefined)),
      markedOf: vi.fn(() => Promise.reject(new Error("store down"))),
    };
    const watch = cancelWatchOf(trees as never, STATE, leases);
    watch.attach({
      stopAfterStep: vi.fn(),
      token: 1,
      isYielded: true,
    });
    await expect(watch.check()).resolves.toBeUndefined();
    expect(watch.signal.aborted).toBe(false);
  });
});
