/**
 * Unit tests for `fence-workers` modules: `child-room`, `queue-reads`, `pre-held`,
 * `fork-permit`, `fork-slot`, and `fork-watch`.
 */
import { describe, expect, it, vi } from "vitest";
import { childRoomOf, whenRoomIsLeft } from "../../src/app/remote/child-room.js";
import { ForkPermit } from "../../src/app/remote/fork-permit.js";
import { ForkSlot, slotForFork } from "../../src/app/remote/fork-slot.js";
import { ForkWatch } from "../../src/app/remote/fork-watch.js";
import type { ForkHandle } from "../../src/app/remote/fork-handle.js";
import { childGivenBack } from "../../src/app/remote/pre-held.js";
import { claimedChild, queuedIsolatedRows } from "../../src/app/remote/queue-reads.js";
import type { QueueFairnessWiring } from "../../src/app/remote/queue-fairness-wiring.js";
import type { StepCapacity, StepHolds } from "../../src/app/step-slots.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import type {
  ChildExecutionQueueRepository,
  QueuedChildExecution,
} from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const ROW: QueuedChildExecution = {
  tenantId: "acme",
  executionId: "child-1",
  rootExecutionId: "root-1",
  parentExecutionId: "root-1",
  rootWorkflow: "root",
  workflow: "child",
  depth: 2,
  status: ExecutionRecordStatus.Running,
  instanceId: "inst-1",
  run: "{}",
  queuedAt: new Date(0),
};

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("child-room: childRoomOf and whenRoomIsLeft", () => {
  it("excludes parents waiting on remote children when counting room", () => {
    const cap = asFixture<StepCapacity>({
      maxConcurrentSteps: 2,
      activeSteps: () => 0,
      freeSlots: () => 2,
      holdsSlot: () => false,
    });
    const claimed = new Map([
      ["acme\0c-wait", { tenantId: "acme", executionId: "c-wait" }],
      ["acme\0c-work", { tenantId: "acme", executionId: "c-work" }],
    ]);
    const holder = {};
    remoteChildSignals.parentWaits("acme\0c-wait", holder, true);
    try {
      expect(childRoomOf(cap, claimed)).toBe(1);
    } finally {
      remoteChildSignals.parentWaits("acme\0c-wait", holder, false);
    }
  });

  it("whenRoomIsLeft returns a no-op without capacity, and fires only when a claimed key starts waiting", () => {
    const look = vi.fn();
    const claimed = new Map([["acme\0c-1", { tenantId: "acme", executionId: "c-1" }]]);
    const holder = {};
    const unsubNoCap = whenRoomIsLeft(undefined, claimed, look);
    remoteChildSignals.parentWaits("acme\0c-1", holder, true);
    remoteChildSignals.parentWaits("acme\0c-1", holder, false);
    unsubNoCap();
    expect(look).not.toHaveBeenCalled();

    const cap = asFixture<StepCapacity>({ maxConcurrentSteps: 2 });
    const unsub = whenRoomIsLeft(cap, claimed, look);
    try {
      remoteChildSignals.parentWaits("acme\0other", holder, true);
      remoteChildSignals.parentWaits("acme\0other", holder, false);
      expect(look).not.toHaveBeenCalled();

      remoteChildSignals.parentWaits("acme\0c-1", holder, true);
      expect(look).toHaveBeenCalledTimes(1);
      remoteChildSignals.parentWaits("acme\0c-1", holder, false);
      expect(look).toHaveBeenCalledTimes(1);
    } finally {
      unsub();
    }
  });
});

describe("queue-reads: queuedIsolatedRows and claimedChild", () => {
  const log = asFixture<FrameworkLog>({ warn: vi.fn() });

  it("queuedIsolatedRows uses claimFor('child') when split-counted, and returns [] on failure", async () => {
    const findIsolated = vi.fn(() => Promise.resolve([ROW]));
    const queue = asFixture<ChildExecutionQueueRepository>({
      findQueuedIsolatedWorkerChildren: findIsolated,
    });
    const claimFor = vi.fn(() => Promise.resolve({ limit: 1 }));
    const claim = vi.fn(() => ({ limit: 2 }));
    const splitFairness = asFixture<QueueFairnessWiring>({
      isSplitCounted: true,
      claimFor,
      claim,
    });
    expect(await queuedIsolatedRows({ queue, log, fairness: splitFairness }, 3)).toEqual([ROW]);
    expect(claimFor).toHaveBeenCalledExactlyOnceWith("child");
    expect(claim).not.toHaveBeenCalled();
    expect(findIsolated).toHaveBeenCalledWith(3, undefined, { limit: 1 });

    const nonSplit = asFixture<QueueFairnessWiring>({ isSplitCounted: false, claimFor, claim });
    await queuedIsolatedRows({ queue, log, fairness: nonSplit }, 3);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(findIsolated).toHaveBeenLastCalledWith(3, undefined, { limit: 2 });

    findIsolated.mockRejectedValueOnce(new Error("boom"));
    expect(await queuedIsolatedRows({ queue, log }, 3)).toStrictEqual([]);
  });

  it("claimedChild passes 'child' to fairness.claimed and calls skippedWhileWaiting only when nothing claimed", async () => {
    const claimFirst = vi.fn(() => Promise.resolve<QueuedChildExecution | undefined>(undefined));
    const queue = asFixture<ChildExecutionQueueRepository>({
      claimFirstByStatusQueuedOrderByDepthDesc: claimFirst,
    });
    const claimed = vi.fn((_kind: string, fn: () => Promise<QueuedChildExecution | undefined>) =>
      fn(),
    );
    const skippedWhileWaiting = vi.fn(() => Promise.resolve());
    const fairness = asFixture<QueueFairnessWiring>({ claimed, skippedWhileWaiting });

    expect(await claimedChild({ queue, log, fairness })).toBeUndefined();
    expect(claimed).toHaveBeenCalledWith("child", expect.any(Function));
    expect(skippedWhileWaiting).toHaveBeenCalledExactlyOnceWith("child", queue);

    skippedWhileWaiting.mockClear();
    claimFirst.mockResolvedValueOnce(ROW);
    expect(await claimedChild({ queue, log, fairness })).toBe(ROW);
    expect(skippedWhileWaiting).not.toHaveBeenCalled();
  });
});

describe("pre-held: childGivenBack", () => {
  it("logs child-queue.failed with executionId and tenantId when requeue fails", async () => {
    const warn = vi.fn();
    const queue = asFixture<ChildExecutionQueueRepository>({
      requeueIfClaimed: vi.fn(() => Promise.reject(new Error("db down"))),
    });
    await childGivenBack(
      { queue, log: asFixture<FrameworkLog>({ warn }) },
      { ...ROW, claimedAt: new Date(1000) },
      () => undefined,
    );
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "child-queue.failed",
      expect.stringContaining("child-1"),
      { executionId: "child-1", tenantId: "acme" },
    );
  });
});

describe("fork-permit: granted resolves on abort and wakes once per wait", () => {
  it("returns false immediately for already aborted signal, and resolves waiting granted on given(wait)", async () => {
    const permit = new ForkPermit(() => undefined);
    permit.waits(true);
    expect(await permit.granted(AbortSignal.abort())).toBe(false);

    const waiting = permit.granted(new AbortController().signal);
    permit.given(1);
    expect(await waiting).toBe(true);
  });

  it("resolves immediately without attaching a listener when the combined signal is already aborted, and uses once: true otherwise", async () => {
    const already = new ForkPermit(() => undefined);
    already.waits(true);
    const aborted = new AbortController();
    const abortedAdd = vi.spyOn(aborted.signal, "addEventListener");
    const anyAlready = vi.spyOn(AbortSignal, "any").mockImplementationOnce(() => {
      already.given(1);
      aborted.abort();
      return aborted.signal;
    });
    try {
      const done = already.granted(new AbortController().signal);
      expect(abortedAdd).not.toHaveBeenCalled();
      expect(await done).toBe(true);
    } finally {
      aborted.signal.dispatchEvent(new Event("abort"));
      anyAlready.mockRestore();
      abortedAdd.mockRestore();
    }

    const pending = new ForkPermit(() => undefined);
    pending.waits(true);
    const combined = new AbortController();
    const combinedAdd = vi.spyOn(combined.signal, "addEventListener");
    const anyCombined = vi.spyOn(AbortSignal, "any").mockReturnValueOnce(combined.signal);
    try {
      const waiting = pending.granted(new AbortController().signal);
      expect(combinedAdd).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
      pending.given(1);
      combined.abort();
      expect(await waiting).toBe(true);
    } finally {
      anyCombined.mockRestore();
      combinedAdd.mockRestore();
    }
  });
});

describe("fork-slot: ForkSlot and slotForFork", () => {
  it("releases a hold granted after unwanted aborted, and passes closesBranch flags", async () => {
    const release = vi.fn();
    let resolveTake: (hold: { release: () => void } | undefined) => void = () => undefined;
    const take = vi.fn(
      () =>
        new Promise<{ release: () => void } | undefined>((resolve) => {
          resolveTake = resolve;
        }),
    );
    const slots = asFixture<StepHolds>({ freeSlots: () => 1, take });
    const fork = new ForkSlot(slots, 3, { release });

    expect(fork.waits(true, () => undefined)).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(fork.waits(true, () => undefined)).toBe(false);

    const granted = vi.fn();
    expect(fork.waits(false, granted)).toBe(false);
    expect(take).toHaveBeenCalledWith({ depth: 3, closesBranch: true }, expect.any(AbortSignal));
    fork.end();
    const lateRelease = vi.fn();
    resolveTake({ release: lateRelease });
    await flush();
    expect(lateRelease).toHaveBeenCalledTimes(1);
    expect(granted).not.toHaveBeenCalled();

    const freshRelease = vi.fn();
    take.mockResolvedValueOnce({ release: freshRelease });
    const newHold = await slotForFork(slots, 4, new AbortController().signal);
    expect(newHold).toMatchObject({ release: freshRelease });
    expect(take).toHaveBeenLastCalledWith(
      { depth: 4, closesBranch: false },
      expect.any(AbortSignal),
    );
  });

  it("ignores waits when slots is undefined, ended, or already in the same state; returns false when releasing without a hold", () => {
    const noCapRelease = vi.fn();
    const noCap = new ForkSlot(undefined, 1, { release: noCapRelease });
    expect(noCap.waits(true, () => undefined)).toBe(false);
    expect(noCapRelease).not.toHaveBeenCalled();

    const take = vi.fn(() => new Promise<undefined>(() => undefined));
    const slots = asFixture<StepHolds>({ freeSlots: () => 1, take });
    const holdRelease = vi.fn();
    const fork = new ForkSlot(slots, 2, { release: holdRelease });
    // already not waiting (false -> false): must not call slots.take
    expect(fork.waits(false, () => undefined)).toBe(false);
    expect(take).not.toHaveBeenCalled();

    // waiting releases the hold (returns true)
    expect(fork.waits(true, () => undefined)).toBe(true);
    expect(holdRelease).toHaveBeenCalledTimes(1);

    // ending while waiting: waits(false) must not call slots.take
    fork.end();
    expect(fork.waits(false, () => undefined)).toBe(false);
    expect(take).not.toHaveBeenCalled();

    // waiting again while no hold is held must return false
    const pending = new ForkSlot(slots, 2, { release: vi.fn() });
    expect(pending.waits(true, () => undefined)).toBe(true);
    expect(pending.waits(false, () => undefined)).toBe(false);
    expect(take).toHaveBeenCalledTimes(1);
    expect(pending.waits(true, () => undefined)).toBe(false);
    pending.end();
  });
});

describe("fork-watch: row undefined, Claim.Lost vs Claim.Over, ended() idempotency, and log details", () => {
  function setup(find: ReturnType<typeof vi.fn>) {
    const clock = new VirtualClock();
    const warn = vi.fn();
    let resolveExit: () => void = () => undefined;
    const ask = vi.fn();
    const terminateGroup = vi.fn();
    const kill = vi.fn();
    const handle = asFixture<ForkHandle>({
      exited: new Promise<void>((resolve) => {
        resolveExit = resolve;
      }),
      ask,
      terminateGroup,
      kill,
    });
    const watch = new ForkWatch(
      {
        queue: { findByTenantIdAndExecutionId: find },
        clock,
        log: asFixture<FrameworkLog>({ warn }),
        shutdownTimeout: seconds(5),
      },
      handle,
      { tenantId: "acme", executionId: "child-1" },
    );
    return {
      watch,
      clock,
      warn,
      ask,
      terminateGroup,
      kill,
      exit: () => {
        resolveExit();
      },
    };
  }

  it("treats missing row as Over (asks, waits, ends with ids); does not ask on Lost", async () => {
    const findMissing = vi.fn(() => Promise.resolve(undefined));
    const over = setup(findMissing);
    over.watch.claimed("inst-1");
    over.watch.look();
    await flush();
    expect(over.ask).toHaveBeenCalledTimes(1);
    await over.clock.advance(seconds(30));
    await flush();
    expect(over.warn).toHaveBeenCalledWith(
      "isolated-worker.ended-hung",
      expect.stringContaining("child-1"),
      { executionId: "child-1", tenantId: "acme" },
    );
    expect(over.terminateGroup).toHaveBeenCalledTimes(1);

    const findQueued = vi.fn(() =>
      Promise.resolve({ ...ROW, status: ExecutionRecordStatus.Queued }),
    );
    const lost = setup(findQueued);
    lost.watch.claimed("inst-1");
    lost.watch.look();
    await flush();
    expect(lost.ask).not.toHaveBeenCalled();
    lost.watch.answered();
    await lost.clock.advance(seconds(5));
    await flush();
    expect(lost.terminateGroup).toHaveBeenCalledTimes(1);
    lost.exit();
    over.exit();
  });

  it("ended() aborts start timeout and ignores a second call; look() re-arms after finishing and skips if exited", async () => {
    const find = vi.fn(() => Promise.resolve(ROW));
    const s = setup(find);
    s.watch.ended();
    s.watch.ended();
    await s.clock.advance(seconds(10));
    await flush();
    expect(s.kill).toHaveBeenCalledTimes(1);
    expect(s.warn).toHaveBeenCalledTimes(1);
    s.exit();

    // start timeout is aborted when ended() is called before it elapses
    const clockStart = new VirtualClock();
    const warnStart = vi.fn();
    const terminateStart = vi.fn();
    const killStart = vi.fn();
    let exitStart: () => void = () => undefined;
    const watchStart = new ForkWatch(
      {
        queue: { findByTenantIdAndExecutionId: find },
        clock: clockStart,
        log: asFixture<FrameworkLog>({ warn: warnStart }),
        startTimeout: seconds(5),
        shutdownTimeout: seconds(100),
      },
      asFixture<ForkHandle>({
        exited: new Promise<void>((resolve) => {
          exitStart = resolve;
        }),
        ask: vi.fn(),
        terminateGroup: terminateStart,
        kill: killStart,
      }),
      { tenantId: "acme", executionId: "child-1" },
    );
    watchStart.ended();
    // advance in two steps so a chained GRACE sleep after startTimeout would also expire if #started were not aborted
    await clockStart.advance(seconds(5));
    await clockStart.advance(seconds(5));
    await flush();
    expect(terminateStart).not.toHaveBeenCalled();
    expect(warnStart).not.toHaveBeenCalled();
    exitStart();

    // concurrent look() is deduplicated while the first read is still pending
    let resolvePending: (row: QueuedChildExecution | undefined) => void = () => undefined;
    const findPending = vi.fn(
      () =>
        new Promise<QueuedChildExecution | undefined>((resolve) => {
          resolvePending = resolve;
        }),
    );
    const sPending = setup(findPending);
    sPending.watch.claimed("inst-1");
    sPending.watch.look();
    sPending.watch.look();
    await flush();
    expect(findPending).toHaveBeenCalledTimes(1);
    resolvePending(ROW);
    await flush();
    sPending.exit();

    // exiting while waiting for Claim.Over answer aborts termination cleanly
    const sExit = setup(vi.fn(() => Promise.resolve(undefined)));
    sExit.watch.claimed("inst-1");
    sExit.watch.look();
    await flush();
    expect(sExit.ask).toHaveBeenCalledTimes(1);
    sExit.exit();
    await flush();
    expect(sExit.terminateGroup).not.toHaveBeenCalled();
    expect(sExit.warn).not.toHaveBeenCalled();

    // once #end sets closing, a subsequent look() does not query the store again
    const findLost = vi.fn(() => Promise.resolve({ ...ROW, status: ExecutionRecordStatus.Queued }));
    const sClosing = setup(findLost);
    sClosing.watch.claimed("inst-1");
    sClosing.watch.look();
    await flush();
    await sClosing.clock.advance(seconds(5));
    await flush();
    expect(sClosing.terminateGroup).toHaveBeenCalledTimes(1);
    expect(findLost).toHaveBeenCalledTimes(2);
    // finish #end's GRACE wait so #isLooking becomes false while the process has not exited yet
    await sClosing.clock.advance(seconds(5));
    await flush();
    sClosing.watch.look();
    await flush();
    expect(findLost).toHaveBeenCalledTimes(2);
    sClosing.exit();

    const findLater = vi.fn(() => Promise.resolve(ROW));
    const s2 = setup(findLater);
    s2.watch.claimed("inst-1");
    s2.watch.look();
    await flush();
    s2.watch.look();
    await flush();
    expect(findLater).toHaveBeenCalledTimes(2);
    s2.exit();
    await flush();
    s2.watch.look();
    await flush();
    expect(findLater).toHaveBeenCalledTimes(2);
  });
});
