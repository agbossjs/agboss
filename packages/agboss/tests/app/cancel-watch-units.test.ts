/**
 * #1356 (cancel shard) — the holder's watch over its tree's stop and pause (#1341b, #1341c): what a check does with a stop or a
 * pause by its mode, which error aborts it, and what a lease is told when the watch starts on it.
 */
import { describe, expect, it, vi } from "vitest";
import { cancelWatchOf, watchedBy } from "../../src/app/cancel-watch.js";
import { CANCEL_REQUEST_KEY } from "../../src/app/interrupt-requests.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import {
  ExecutionPausedError,
  ExecutionPauseFencedError,
  ExecutionStoppedError,
  ExecutionStopFencedError,
} from "../../src/app/lease-stopped.js";
import { requestChecksOf } from "../../src/app/request-checks.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";

const STATE = { runId: "root-1", threadId: "thread-1", tenantId: "acme", startedVersion: "1" };
const TREE = { tenantId: "acme", rootExecutionId: "root-1" };

const treesHolding = async (value?: unknown) => {
  const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  if (value !== undefined) await trees.saveIfAbsentInTree(TREE, CANCEL_REQUEST_KEY, value as never);
  return trees;
};

const leaseOf = (isYielded = false) => ({
  stopAfterStep: vi.fn(),
  token: 3,
  isYielded,
  afterEachRenewal: vi.fn(),
  whenCancelFound: vi.fn(),
});

describe("#1356: the holder's watch over a stop", () => {
  it("lets the step in flight finish for an AfterStep stop: the lease is told, the run is not aborted", async () => {
    const watch = cancelWatchOf(
      await treesHolding({ kind: "stop", mode: "after-step", reason: "why" }),
      STATE,
    );
    const lease = leaseOf();
    watch.attach(lease);
    await watch.check();
    expect(watch.signal.aborted).toBe(false);
    expect(lease.stopAfterStep).toHaveBeenCalledTimes(1);
    const [error] = lease.stopAfterStep.mock.calls[0] as [ExecutionStoppedError];
    expect(error).toBeInstanceOf(ExecutionStoppedError);
    expect(error.message).toBe('thread "thread-1" was stopped');
    expect(error.details).toStrictEqual({ reason: "why" });
  });

  it("finds an AfterStep stop with no lease attached yet and tells nobody", async () => {
    const watch = cancelWatchOf(await treesHolding({ kind: "stop", mode: "after-step" }), STATE);
    await expect(watch.check()).resolves.toBeUndefined();
    expect(watch.signal.aborted).toBe(false);
  });

  it("aborts the run at once for an Immediate stop, and for a cancel whatever its mode", async () => {
    const stop = cancelWatchOf(await treesHolding({ kind: "stop", mode: "immediate" }), STATE);
    const lease = leaseOf();
    stop.attach(lease);
    await stop.check();
    expect(stop.signal.reason).toBeInstanceOf(ExecutionStoppedError);
    expect(lease.stopAfterStep).not.toHaveBeenCalled();
    const cancel = cancelWatchOf(await treesHolding({ mode: "after-step" }), STATE);
    cancel.attach(lease);
    await cancel.check();
    expect(cancel.signal.reason).toBeInstanceOf(ExecutionCancelledError);
    expect(cancel.signal.reason).not.toBeInstanceOf(ExecutionStoppedError);
    expect(lease.stopAfterStep).not.toHaveBeenCalled();
  });

  it("takes the mode a stop's lease mark escalated to, not the key's first one", async () => {
    const watch = cancelWatchOf(await treesHolding({ kind: "stop", mode: "after-step" }), STATE, {
      isCancelRequested: () => Promise.resolve(false),
      stopOf: () => Promise.resolve({ mode: InterruptMode.Immediate }),
      markedOf: () => Promise.resolve({ isCancelRequested: false }),
    });
    await watch.check();
    expect(watch.signal.reason).toBeInstanceOf(ExecutionStoppedError);
  });
});

describe("#1356: the holder's watch over a pause", () => {
  const leasesPaused = (mode: InterruptMode, reason?: string) =>
    ({
      isCancelRequested: () => Promise.resolve(false),
      stopOf: () => Promise.resolve(undefined),
      markedOf: vi.fn(() =>
        Promise.resolve({
          isCancelRequested: false,
          pause: { mode, ...(reason === undefined ? {} : { reason }) },
        }),
      ),
    }) as never;

  it("is looked for only when there is no cancel or stop", async () => {
    const leases = leasesPaused(InterruptMode.Immediate);
    const stop = cancelWatchOf(
      await treesHolding({ kind: "stop", mode: "immediate" }),
      STATE,
      leases,
    );
    await stop.check();
    expect(stop.signal.reason).not.toBeInstanceOf(ExecutionPausedError);
    expect((leases as { markedOf: unknown }).markedOf).not.toHaveBeenCalled();
  });

  it("aborts the run for an Immediate pause, with the pause's reason in the error", async () => {
    const leases = leasesPaused(InterruptMode.Immediate, "maintenance");
    const watch = cancelWatchOf(await treesHolding(), STATE, leases);
    await watch.check();
    expect(watch.signal.reason).toBeInstanceOf(ExecutionPausedError);
    expect(watch.signal.reason).toMatchObject({
      message: 'thread "thread-1" was paused',
      details: { reason: "maintenance" },
    });
  });

  it("lets the step finish for an AfterStep pause: the lease is told with the pause's error", async () => {
    const watch = cancelWatchOf(
      await treesHolding(),
      STATE,
      leasesPaused(InterruptMode.AfterStep, "later"),
    );
    const lease = leaseOf();
    watch.attach(lease);
    await watch.check();
    expect(watch.signal.aborted).toBe(false);
    expect(lease.stopAfterStep).toHaveBeenCalledWith(expect.any(ExecutionPausedError));
  });

  it("finds an AfterStep pause with no lease attached yet and tells nobody", async () => {
    const watch = cancelWatchOf(await treesHolding(), STATE, leasesPaused(InterruptMode.AfterStep));
    await expect(watch.check()).resolves.toBeUndefined();
    expect(watch.signal.aborted).toBe(false);
  });

  it("finds nothing when nothing is paused", async () => {
    const watch = cancelWatchOf(await treesHolding(), STATE, {
      isCancelRequested: () => Promise.resolve(false),
      stopOf: () => Promise.resolve(undefined),
      markedOf: () => Promise.resolve({ isCancelRequested: false }),
    });
    await watch.check();
    expect(watch.signal.aborted).toBe(false);
  });
});

describe("#1882: a mark with no key, read by a holder that waits for remote children: its caller dead between the two or an erasure's", () => {
  const leasesMarked = (marks: object) => ({
    isCancelRequested: () => Promise.resolve(false),
    stopOf: () => Promise.resolve(undefined),
    markedOf: () => Promise.resolve({ isCancelRequested: false, ...marks }),
  });
  const pause = { mode: InterruptMode.Immediate };

  it("a cancel aborts the run as a cancel, before a stop and a pause", async () => {
    const marks = { isCancelRequested: true, stop: { mode: InterruptMode.Immediate }, pause };
    const watch = cancelWatchOf(await treesHolding(), STATE, leasesMarked(marks));
    watch.attach(leaseOf(true));
    await watch.check();
    expect(watch.signal.reason).toBeInstanceOf(ExecutionCancelledError);
    expect(watch.signal.reason).not.toBeInstanceOf(ExecutionStoppedError);
  });

  it("a stop aborts it as a stop, before a pause", async () => {
    const marks = { stop: { mode: InterruptMode.Immediate }, pause };
    const watch = cancelWatchOf(await treesHolding(), STATE, leasesMarked(marks));
    watch.attach(leaseOf(true));
    await watch.check();
    expect(watch.signal.reason).toBeInstanceOf(ExecutionStoppedError);
    expect(watch.signal.reason).not.toBeInstanceOf(ExecutionPausedError);
  });

  it("a holder with a step at work goes on: its next fenced write is refused", async () => {
    const marks = { isCancelRequested: true };
    const watch = cancelWatchOf(await treesHolding(), STATE, leasesMarked(marks));
    watch.attach(leaseOf());
    await watch.check();
    expect(watch.signal.aborted).toBe(false);
  });

  it("marks that cannot be read stop nothing: the next renewal asks again", async () => {
    const watch = cancelWatchOf(await treesHolding(), STATE, {
      ...leasesMarked({}),
      markedOf: () => Promise.reject(new Error("connection reset")),
    });
    await expect(watch.check()).resolves.toBeUndefined();
    expect(watch.signal.aborted).toBe(false);
  });
});

describe("#1356: a write refused and told to the watch", () => {
  const fenced = {
    scopeKey: "acme:lease-1",
    tenantId: "acme",
    rootExecutionId: "root-1",
    leaseExecutionId: "lease-1",
    token: 1,
    effect: "charge",
  };

  it("a pause's refusal parks the run as the pause it is, whatever its kind", async () => {
    const watch = cancelWatchOf(await treesHolding(), STATE);
    watch.abortNow(new ExecutionPauseFencedError(fenced));
    expect(watch.signal.reason).toBeInstanceOf(ExecutionPausedError);
    expect(watch.signal.reason).toHaveProperty("message", 'thread "thread-1" was paused');
  });

  it("a stop's refusal aborts with the thread's stop, a cancel's or none with its cancel", async () => {
    const stop = cancelWatchOf(await treesHolding(), STATE);
    stop.abortNow(new ExecutionStopFencedError(fenced));
    expect(stop.signal.reason).toBeInstanceOf(ExecutionStoppedError);
    expect(stop.signal.reason).not.toBeInstanceOf(ExecutionPausedError);
    expect(stop.signal.reason).toHaveProperty("message", 'thread "thread-1" was stopped');
    const cancel = cancelWatchOf(await treesHolding(), STATE);
    cancel.abortNow(new ExecutionCancelledError());
    expect(cancel.signal.reason).not.toBeInstanceOf(ExecutionStoppedError);
    expect(cancel.signal.reason).toHaveProperty("message", 'thread "thread-1" was cancelled');
  });
});

describe("#1356: the watch started on a lease", () => {
  it("attaches the lease, checks after each renewal and registers its check for the thread when the app is known", async () => {
    const watch = cancelWatchOf(await treesHolding(), STATE);
    const lease = leaseOf();
    const live = {};
    const stop = watchedBy(lease as never, watch, live, { tenantId: "acme", threadId: "thread-1" });
    expect(lease.afterEachRenewal).toHaveBeenCalledWith(watch.check);
    expect(await requestChecksOf(live).checked({ tenantId: "acme", threadId: "thread-1" })).toBe(1);
    expect(stop).toBeTypeOf("function");
    stop?.();
    expect(await requestChecksOf(live).checked({ tenantId: "acme", threadId: "thread-1" })).toBe(0);
  });

  it("registers nothing without the app or without the thread", async () => {
    const watch = cancelWatchOf(await treesHolding(), STATE);
    expect(watchedBy(leaseOf() as never, watch)).toBeUndefined();
    expect(watchedBy(leaseOf() as never, watch, {})).toBeUndefined();
    expect(
      watchedBy(leaseOf() as never, watch, undefined, { tenantId: "acme", threadId: "thread-1" }),
    ).toBeUndefined();
  });

  it("attached, its lease is the one an AfterStep stop is told to", async () => {
    const watch = cancelWatchOf(await treesHolding({ kind: "stop", mode: "after-step" }), STATE);
    const lease = leaseOf();
    watchedBy(lease as never, watch);
    await watch.check();
    expect(lease.stopAfterStep).toHaveBeenCalledTimes(1);
  });
});
