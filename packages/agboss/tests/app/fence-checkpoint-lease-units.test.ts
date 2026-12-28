/**
 * #1852 (shard `fence-checkpoint`): direct unit tests for `observed-pass-wait.ts`,
 * `lease-retake.ts`, `lease-yield-ops.ts`, and `lease-renew-ops.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { leaseReleases } from "../../src/app/lease-releases.js";
import { renewLeaseInBackground, renewLeaseNow } from "../../src/app/lease-renew-ops.js";
import {
  releaseHeldLease,
  releaseLeaseInStore,
  retakeHeldLease,
  retakeLeaseInPlace,
  swapLeaseAboveFence,
} from "../../src/app/lease-retake.js";
import { reclaimLeaseInStore, yieldLeaseInStore } from "../../src/app/lease-yield-ops.js";
import { passWaitOfRun } from "../../src/app/observed-pass-wait.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { LeaseTakeoverReason } from "../../src/infrastructure/execution-audit-log.repository.js";
import type { Clock } from "../../src/infrastructure/clock.js";
import type { ExecutionLease } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { unknownEffectsOf } from "../../src/flow/runtime/compensation/unknown-effects.js";
import type { LeaseTurns } from "../../src/app/lease-yields.js";
import type { LeaseTaking } from "../../src/app/execution-leases.js";
import { seconds } from "../../src/units/index.js";

import type { WaitingMark } from "../../src/app/waiting-mark.js";
import { asFixture } from "../helpers/as-fixture.js";
const TREE = { tenantId: "acme", rootExecutionId: "exec-1" } as const;
const LEASE: ExecutionLease = {
  tenantId: "acme",
  rootExecutionId: "exec-1",
  holderInstanceId: "h-1",
  token: 5,
  expiresAt: new Date(10_000),
  remaining: seconds(10),
};
const NEXT_LEASE: ExecutionLease = { ...LEASE, token: 6 };
const CLOCK = { now: () => new Date(1_000), monotonicNow: () => 1_000 } as Clock;
const TURNS: LeaseTurns = { run: (fn) => fn() } as LeaseTurns;

function makeTaking(over: Record<string, unknown> = {}): LeaseTaking {
  return asFixture<LeaseTaking>({
    repository: {
      acquire: vi.fn().mockResolvedValue(NEXT_LEASE),
      release: vi.fn().mockResolvedValue(undefined),
      retire: vi.fn().mockResolvedValue(undefined),
      renew: vi.fn().mockResolvedValue(20_000),
      recordLostHolder: vi.fn().mockResolvedValue(undefined),
      reclaim: vi.fn().mockResolvedValue(NEXT_LEASE),
      yield: vi.fn().mockResolvedValue(new Date(10_000)),
      treeGoneOf: vi.fn().mockResolvedValue(undefined),
    },
    clock: CLOCK,
    stopping: new AbortController().signal,
    events: undefined,
    ...over,
  });
}

describe("observed-pass-wait (#1852)", () => {
  const makeParts = (over: Record<string, unknown> = {}) =>
    ({
      leases: {
        pauseOf: vi.fn().mockResolvedValue({
          pause: { mode: InterruptMode.Immediate },
          fencedThroughToken: 5,
        }),
      },
      deps: {
        stepEntries: undefined,
        clock: undefined,
        compensation: undefined,
        log: undefined,
      },
      live: { stopDeadline: undefined },
      ...over,
    }) as never;

  const state = {
    runId: "exec-1",
    tenantId: "acme",
    threadId: "t-1",
    startedVersion: "1",
  } as never;

  it("checks isPauseFencedNow across all boundary conditions", async () => {
    const captureTarget = (name: string) => ({
      nodeName: name,
      update: {},
      saver: { putWrites: vi.fn().mockResolvedValue(undefined) },
      graph: { nodes: { [name]: { writers: [] } } },
      config: {
        configurable: {
          thread_id: "t-1",
          checkpoint_ns: "",
          checkpoint_id: "cp-1",
          __pregel_send: vi.fn(),
          __pregel_task_id: "task-1",
        },
      },
    });

    const pauseOf = vi.fn().mockResolvedValue({
      pause: { mode: InterruptMode.Immediate },
      fencedThroughToken: 5,
    });
    const parts = makeParts({ leases: { pauseOf } });
    const waitNoToken = passWaitOfRun(parts, state, {
      signal: new AbortController().signal,
      scopeKey: "s",
      token: undefined,
      leaveToExpire: vi.fn(),
    } as never);
    waitNoToken.capture(captureTarget("s1") as never);
    await waitNoToken.settle();
    expect(pauseOf).not.toHaveBeenCalled();

    const failPause = makeParts({
      leases: { pauseOf: vi.fn().mockRejectedValue(new Error("down")) },
    });
    const waitErr = passWaitOfRun(failPause, state, {
      signal: new AbortController().signal,
      scopeKey: "s",
      token: 5,
      leaveToExpire: vi.fn(),
      retakeAboveFence: vi.fn().mockResolvedValue(true),
    } as never);
    waitErr.capture(captureTarget("s1") as never);
    await expect(waitErr.settle()).resolves.toBeUndefined();

    const waitAbove = passWaitOfRun(makeParts(), state, {
      signal: new AbortController().signal,
      scopeKey: "s",
      token: 6,
      leaveToExpire: vi.fn(),
      retakeAboveFence: vi.fn(),
    } as never);
    waitAbove.capture(captureTarget("s1") as never);
    await expect(waitAbove.settle()).resolves.toBeUndefined();

    const noFence = makeParts({
      leases: { pauseOf: vi.fn().mockResolvedValue({ pause: { mode: InterruptMode.Immediate } }) },
    });
    const retakeNever = vi.fn();
    const waitNoFence = passWaitOfRun(noFence, state, {
      signal: new AbortController().signal,
      scopeKey: "s",
      token: 5,
      leaveToExpire: vi.fn(),
      retakeAboveFence: retakeNever,
    } as never);
    waitNoFence.capture(captureTarget("s1") as never);
    await waitNoFence.settle();
    expect(retakeNever).not.toHaveBeenCalled();
  });

  it("handles every retakeAboveFence outcome and records onUnstored via keepUnknownEffects", async () => {
    const db = new InMemoryDatabase();
    const trees = new InMemoryExecutionTreeRepository(db);
    const captureTarget = () => ({
      nodeName: "book",
      update: {},
      saver: { putWrites: vi.fn().mockResolvedValue(undefined) },
      graph: { nodes: { book: { writers: [] } } },
      config: {
        configurable: {
          thread_id: "t-1",
          checkpoint_ns: "",
          checkpoint_id: "cp-1",
          __pregel_send: vi.fn(),
          __pregel_task_id: "task-1",
        },
      },
    });

    const partsWithTrees = makeParts({
      deps: { stepEntries: undefined, clock: CLOCK, compensation: { trees }, log: undefined },
    });

    const noRetakeLog = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const noRetakeParts = makeParts({
      deps: {
        stepEntries: undefined,
        clock: CLOCK,
        compensation: { trees },
        log: noRetakeLog,
      },
    });
    // Missing retakeAboveFence returns a failed result (cannot proceed)
    const noRetake = passWaitOfRun(noRetakeParts, state, {
      signal: new AbortController().signal,
      scopeKey: "s",
      token: 5,
      leaveToExpire: vi.fn(),
      retakeAboveFence: undefined,
    } as never);
    noRetake.capture(captureTarget() as never);
    await expect(noRetake.settle()).rejects.toThrow("may have taken effect");
    expect(noRetakeLog.warn).toHaveBeenCalledWith(
      "execution.late-write-failed",
      expect.stringContaining("(Error)"),
      { executionId: "exec-1", tenantId: "acme" },
    );
    expect((await unknownEffectsOf({ trees, tree: TREE })).effects).toEqual([
      { name: "book", executionId: "exec-1" },
    ]);

    const takenByOther = passWaitOfRun(partsWithTrees, state, {
      signal: new AbortController().signal,
      scopeKey: "s",
      token: 5,
      leaveToExpire: vi.fn(),
      retakeAboveFence: () => Promise.resolve(false),
    } as never);
    takenByOther.capture(captureTarget() as never);
    await expect(takenByOther.settle()).rejects.toThrow("another instance took the lease");

    // Still fenced after retake calls pauseOf with strict check (throws/fails when store errors!)
    const stillFencedLog = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const stillFencedParts = makeParts({
      deps: {
        stepEntries: undefined,
        clock: undefined,
        compensation: undefined,
        log: stillFencedLog,
      },
      leases: {
        pauseOf: vi
          .fn()
          .mockResolvedValueOnce({
            pause: { mode: InterruptMode.Immediate },
            fencedThroughToken: 5,
          })
          .mockRejectedValueOnce(new Error("store unreadable")),
      },
    });
    const stillFencedErr = passWaitOfRun(stillFencedParts, state, {
      signal: new AbortController().signal,
      scopeKey: "s",
      token: 5,
      leaveToExpire: vi.fn(),
      retakeAboveFence: () => Promise.resolve(true),
    } as never);
    stillFencedErr.capture(captureTarget() as never);
    await expect(stillFencedErr.settle()).rejects.toThrow("may have taken effect");
    expect(stillFencedLog.warn).toHaveBeenCalledWith(
      "execution.late-write-failed",
      expect.stringContaining("(Error)"),
      { executionId: "exec-1", tenantId: "acme" },
    );

    const erasedLog = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const erasedParts = makeParts({
      deps: { stepEntries: undefined, clock: CLOCK, compensation: undefined, log: erasedLog },
    });
    const erasedPut = vi.fn().mockResolvedValue(undefined);
    const erased = passWaitOfRun(erasedParts, state, {
      signal: new AbortController().signal,
      scopeKey: "s",
      token: 5,
      leaveToExpire: vi.fn(),
      retakeAboveFence: () => {
        class Erased extends Error {
          static readonly code = "execution.erased";
        }
        return Promise.reject(new Erased("gone"));
      },
    } as never);
    erased.capture({ ...captureTarget(), saver: { putWrites: erasedPut } } as never);
    await expect(erased.settle()).resolves.toBeUndefined();
    expect(erasedPut).not.toHaveBeenCalled();
    expect(erasedLog.warn).toHaveBeenCalledWith(
      "execution.late-write-refused",
      expect.stringContaining("erased"),
      { executionId: "exec-1", tenantId: "acme" },
    );

    // Non-erased coded error keeps its code in the late-write-failed warning
    class CodedRetake extends Error {
      static readonly code = "retake.boom";
    }
    const failLog = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const failedParts = makeParts({
      deps: { stepEntries: undefined, clock: undefined, compensation: undefined, log: failLog },
    });
    const failed = passWaitOfRun(failedParts, state, {
      signal: new AbortController().signal,
      scopeKey: "s",
      token: 5,
      leaveToExpire: vi.fn(),
      retakeAboveFence: () => Promise.reject(new CodedRetake("store boom")),
    } as never);
    failed.capture(captureTarget() as never);
    await expect(failed.settle()).rejects.toThrow("may have taken effect");
    expect(failLog.warn).toHaveBeenCalledWith(
      "execution.late-write-failed",
      expect.stringContaining("(retake.boom)"),
      { executionId: "exec-1", tenantId: "acme" },
    );

    // Interruption comes from parts.live.stopDeadline and leaveOnInterruption is false
    const leaveToExpire = vi.fn();
    const stopCtrl = new AbortController();
    stopCtrl.abort(new Error("deadline"));
    const deadParts = makeParts({
      live: { stopDeadline: stopCtrl.signal },
      leases: { pauseOf: vi.fn().mockResolvedValue({}) },
    });
    const deadWait = passWaitOfRun(deadParts, state, {
      signal: new AbortController().signal,
      scopeKey: "s",
      token: 5,
      leaveToExpire,
    } as never);
    deadWait.capture({
      ...captureTarget(),
      saver: { putWrites: vi.fn().mockRejectedValue(new Error("temp")) },
    } as never);
    await expect(deadWait.settle()).rejects.toThrow("may have taken effect");
    expect(leaveToExpire).toHaveBeenCalledOnce();

    // Passing leaveOnInterruption: false avoids leaveToExpire on open step interruption
    const leaveNo = vi.fn();
    const entries = new (await import("../../src/flow/runtime/step-entries.js")).StepEntries();
    let releaseStep: () => void = () => undefined;
    const stepWork = entries.track(
      {
        execution: {
          executionId: "exec-1",
          threadId: "t-1",
          tenant: { tenantId: "acme" },
          workflow: { name: "wf", version: "1", startedVersion: "1" },
          values: {},
          signal: new AbortController().signal,
          lease: {
            scopeKey: "s",
            leaseExecutionId: "exec-1",
            assertHeld: () => undefined,
            signal: new AbortController().signal,
          },
        },
        step: { nodeId: "n", component: { name: "n", kind: "action" }, visitNumber: 1 },
        services: {},
      } as never,
      () =>
        new Promise<void>((r) => {
          releaseStep = r;
        }),
    );
    const openParts = makeParts({
      deps: { stepEntries: entries, clock: undefined, compensation: undefined, log: undefined },
      live: { stopDeadline: stopCtrl.signal },
    });
    const openWait = passWaitOfRun(openParts, state, {
      signal: new AbortController().signal,
      scopeKey: "s",
      token: 5,
      leaveToExpire: leaveNo,
    } as never);
    await openWait.settle();
    expect(leaveNo).not.toHaveBeenCalled();
    releaseStep();
    await stepWork;

    // Undefined clock & compensation fall back cleanly to systemClock / COMPENSATION_TIMEOUT
    const fallbackWait = passWaitOfRun(
      makeParts({ leases: { pauseOf: vi.fn().mockResolvedValue({}) } }),
      state,
      {
        signal: new AbortController().signal,
        scopeKey: "s",
        token: 5,
        leaveToExpire: vi.fn(),
      } as never,
    );
    fallbackWait.capture({
      ...captureTarget(),
      saver: {
        putWrites: vi
          .fn()
          .mockRejectedValueOnce(new Error("blip1"))
          .mockRejectedValueOnce(new Error("blip2"))
          .mockResolvedValue(undefined),
      },
    } as never);
    await expect(fallbackWait.settle()).resolves.toBeUndefined();

    const okParts = makeParts({
      leases: {
        pauseOf: vi
          .fn()
          .mockResolvedValueOnce({
            pause: { mode: InterruptMode.Immediate },
            fencedThroughToken: 5,
          })
          .mockResolvedValueOnce({
            pause: { mode: InterruptMode.Immediate },
            fencedThroughToken: 4,
          }),
      },
    });
    const okWait = passWaitOfRun(okParts, state, {
      signal: new AbortController().signal,
      scopeKey: "s",
      token: 5,
      leaveToExpire: vi.fn(),
      retakeAboveFence: () => Promise.resolve(true),
    } as never);
    okWait.capture(captureTarget() as never);
    await expect(okWait.settle()).resolves.toBeUndefined();

    // Explicit compensation.timeout is passed through instead of COMPENSATION_TIMEOUT
    const sleeps: number[] = [];
    const customClock: Clock = {
      now: () => new Date(1_000),
      monotonicNow: () => 1_000,
      sleep: (delay: number) => {
        sleeps.push(delay);
        return new Promise<void>(() => undefined);
      },
    };
    const entriesCustom = new (
      await import("../../src/flow/runtime/step-entries.js")
    ).StepEntries();
    let releaseCustom: () => void = () => undefined;
    const customWork = entriesCustom.track(
      {
        execution: {
          executionId: "exec-1",
          threadId: "t-1",
          tenant: { tenantId: "acme" },
          workflow: { name: "wf", version: "1", startedVersion: "1" },
          values: {},
          signal: new AbortController().signal,
          lease: {
            scopeKey: "s",
            leaseExecutionId: "exec-1",
            assertHeld: () => undefined,
            signal: new AbortController().signal,
          },
        },
        step: { nodeId: "n", component: { name: "n", kind: "action" }, visitNumber: 1 },
        services: {},
      } as never,
      () =>
        new Promise<void>((r) => {
          releaseCustom = r;
        }),
    );
    const customWait = passWaitOfRun(
      makeParts({
        deps: {
          stepEntries: entriesCustom,
          clock: customClock,
          compensation: { timeout: seconds(2) },
          log: undefined,
        },
        leases: { pauseOf: vi.fn().mockResolvedValue({}) },
      }),
      state,
      {
        signal: new AbortController().signal,
        scopeKey: "s",
        token: 5,
        leaveToExpire: vi.fn(),
      } as never,
    );
    const customSettling = customWait.settle();
    expect(sleeps).toEqual([seconds(2)]);
    releaseCustom();
    await customWork;
    await customSettling;
  });
});

describe("lease-retake (#1852)", () => {
  it("swaps lease above fence on success, missing next, lossNoted failure, and take defaults", async () => {
    const TAKEN_OVER_NEXT: ExecutionLease = {
      ...NEXT_LEASE,
      takenOverFrom: { holderInstanceId: "h-old", token: 4 },
    };
    const noteReading = vi.fn().mockResolvedValue({ isAtLimit: false, read: vi.fn() });
    const onLostCb = vi.fn().mockResolvedValue(undefined);
    const taking = makeTaking({
      noteReading,
      onLost: onLostCb,
      repository: {
        acquire: vi.fn().mockResolvedValue(TAKEN_OVER_NEXT),
        release: vi.fn().mockResolvedValue(undefined),
        retire: vi.fn().mockResolvedValue(undefined),
        renew: vi.fn().mockResolvedValue(20_000),
        recordLostHolder: vi.fn().mockResolvedValue(undefined),
        reclaim: vi.fn().mockResolvedValue(TAKEN_OVER_NEXT),
        yield: vi.fn().mockResolvedValue(new Date(10_000)),
        treeGoneOf: vi.fn().mockResolvedValue(undefined),
      },
    });
    const onLost = vi.fn();
    const notifySpy = vi.spyOn(leaseReleases, "notify");
    const res = await swapLeaseAboveFence(
      taking.repository,
      taking,
      TREE,
      CLOCK,
      LEASE,
      undefined,
      onLost,
    );
    expect(res?.next).toBe(TAKEN_OVER_NEXT);
    expect(onLost).not.toHaveBeenCalled();
    expect(notifySpy).toHaveBeenCalledWith(`${TREE.tenantId}\u0000${TREE.rootExecutionId}`);
    expect(noteReading).toHaveBeenCalledWith(TAKEN_OVER_NEXT, {
      reason: LeaseTakeoverReason.Reclaimed,
    });

    const acquire = vi.fn().mockResolvedValue(TAKEN_OVER_NEXT);
    const readDone = vi.fn().mockResolvedValue(undefined);
    const noteReadingWithTake = vi.fn().mockResolvedValue({ isAtLimit: false, read: readDone });
    const withTake = makeTaking({
      noteReading: noteReadingWithTake,
      onLost: vi.fn().mockResolvedValue(undefined),
      repository: {
        acquire,
        release: vi.fn().mockResolvedValue(undefined),
        retire: vi.fn().mockResolvedValue(undefined),
        renew: vi.fn().mockResolvedValue(20_000),
        recordLostHolder: vi.fn().mockResolvedValue(undefined),
        reclaim: vi.fn().mockResolvedValue(TAKEN_OVER_NEXT),
        yield: vi.fn().mockResolvedValue(new Date(10_000)),
        treeGoneOf: vi.fn().mockResolvedValue(undefined),
      },
    });
    await swapLeaseAboveFence(
      withTake.repository,
      withTake,
      TREE,
      CLOCK,
      LEASE,
      { reason: LeaseTakeoverReason.Recovered, isReading: true },
      onLost,
    );
    expect(acquire).toHaveBeenCalledOnce();
    expect(noteReadingWithTake).toHaveBeenCalledWith(TAKEN_OVER_NEXT, {
      reason: LeaseTakeoverReason.Recovered,
      isReading: false,
    });
    expect(readDone).toHaveBeenCalledOnce();

    const noAcquire = makeTaking({
      repository: {
        release: vi.fn().mockResolvedValue(undefined),
        acquire: vi.fn().mockResolvedValue(undefined),
        treeGoneOf: vi.fn().mockResolvedValue(undefined),
      },
    });
    const lost1 = vi.fn();
    expect(
      await swapLeaseAboveFence(
        noAcquire.repository,
        noAcquire,
        TREE,
        CLOCK,
        LEASE,
        undefined,
        lost1,
      ),
    ).toBeUndefined();
    expect(lost1.mock.calls[0]?.[0]).toBeInstanceOf(ExecutionLeaseLostError);
    expect((lost1.mock.calls[0]?.[0] as ExecutionLeaseLostError).rootExecutionId).toBe(
      TREE.rootExecutionId,
    );

    // lossNoted returning undefined calls onLost and returns undefined
    const lossFail = makeTaking({
      onLost: vi.fn().mockRejectedValue(new Error("cannot record loss")),
      repository: {
        release: vi.fn().mockResolvedValue(undefined),
        acquire: vi.fn().mockResolvedValue(TAKEN_OVER_NEXT),
        recordLostHolder: vi.fn().mockResolvedValue(undefined),
        treeGoneOf: vi.fn().mockResolvedValue(undefined),
      },
    });
    const lostLoss = vi.fn();
    expect(
      await swapLeaseAboveFence(
        lossFail.repository,
        lossFail,
        TREE,
        CLOCK,
        LEASE,
        undefined,
        lostLoss,
      ),
    ).toBeUndefined();
    expect(lostLoss.mock.calls[0]?.[0]).toMatchObject({ rootExecutionId: TREE.rootExecutionId });
    notifySpy.mockRestore();

    const errAcquire = new Error("acquire failed");
    const failAcquire = makeTaking({
      repository: {
        release: vi.fn().mockResolvedValue(undefined),
        acquire: vi.fn().mockRejectedValue(errAcquire),
        treeGoneOf: vi.fn().mockResolvedValue(undefined),
      },
    });
    const lost2 = vi.fn();
    await expect(
      swapLeaseAboveFence(
        failAcquire.repository,
        failAcquire,
        TREE,
        CLOCK,
        LEASE,
        undefined,
        lost2,
      ),
    ).rejects.toBe(errAcquire);
    expect(lost2).toHaveBeenCalledExactlyOnceWith(errAcquire);
  });

  it("coordinates retakeLeaseInPlace and releaseLeaseInStore", async () => {
    const taking = makeTaking();
    const onApplied = vi.fn();
    const report = vi.fn().mockResolvedValue(undefined);
    expect(
      await retakeLeaseInPlace({
        repository: taking.repository,
        taking,
        tree: TREE,
        clock: CLOCK,
        take: undefined,
        old: LEASE,
        onLost: vi.fn(),
        onApplied,
        report,
      }),
    ).toBe(true);
    expect(onApplied).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledExactlyOnceWith(NEXT_LEASE);

    const failTake = makeTaking({
      repository: {
        release: vi.fn().mockResolvedValue(undefined),
        acquire: vi.fn().mockResolvedValue(undefined),
        treeGoneOf: vi.fn().mockResolvedValue(undefined),
      },
    });
    const onApplied2 = vi.fn();
    expect(
      await retakeLeaseInPlace({
        repository: failTake.repository,
        taking: failTake,
        tree: TREE,
        clock: CLOCK,
        take: undefined,
        old: LEASE,
        onLost: vi.fn(),
        onApplied: onApplied2,
        report: vi.fn(),
      }),
    ).toBe(false);
    expect(onApplied2).not.toHaveBeenCalled();

    const rel = vi.fn().mockResolvedValue(undefined);
    const ret = vi.fn().mockResolvedValue(undefined);
    const repo = { release: rel, retire: ret } as never;
    const heldAt = vi.fn((c: ExecutionLease | undefined) => c ?? LEASE);
    const notifyRel = vi.spyOn(leaseReleases, "notify");
    await releaseLeaseInStore(repo, TREE, LEASE, false, false, heldAt);
    expect(rel).not.toHaveBeenCalled();
    expect(ret).not.toHaveBeenCalled();
    expect(notifyRel).toHaveBeenCalledTimes(1);
    await releaseLeaseInStore(repo, TREE, LEASE, true, false, heldAt);
    expect(rel).toHaveBeenCalledExactlyOnceWith(LEASE);
    expect(notifyRel).toHaveBeenCalledTimes(2);
    await releaseLeaseInStore(repo, TREE, LEASE, true, true, heldAt);
    expect(ret).toHaveBeenCalledExactlyOnceWith(LEASE);
    notifyRel.mockRestore();
  });

  it("handles retakeHeldLease guards and success path", async () => {
    const taking = makeTaking();
    const lost = new AbortController();
    lost.abort(new Error("already lost"));
    await expect(
      retakeHeldLease({
        repository: taking.repository,
        taking,
        tree: TREE,
        clock: CLOCK,
        take: undefined,
        turns: TURNS,
        lost,
        stopped: new AbortController(),
        forgetHolder: vi.fn(),
        current: () => LEASE,
        clearCurrent: vi.fn(),
        onApplied: vi.fn(),
      }),
    ).rejects.toThrow("already lost");

    const stopped = new AbortController();
    stopped.abort();
    await expect(
      retakeHeldLease({
        repository: taking.repository,
        taking,
        tree: TREE,
        clock: CLOCK,
        take: undefined,
        turns: TURNS,
        lost: new AbortController(),
        stopped,
        forgetHolder: vi.fn(),
        current: () => LEASE,
        clearCurrent: vi.fn(),
        onApplied: vi.fn(),
      }),
    ).rejects.toMatchObject({ rootExecutionId: TREE.rootExecutionId });

    await expect(
      retakeHeldLease({
        repository: taking.repository,
        taking,
        tree: TREE,
        clock: CLOCK,
        take: undefined,
        turns: TURNS,
        lost: new AbortController(),
        stopped: new AbortController(),
        forgetHolder: vi.fn(),
        current: () => undefined,
        clearCurrent: vi.fn(),
        onApplied: vi.fn(),
      }),
    ).rejects.toMatchObject({ rootExecutionId: TREE.rootExecutionId });

    // Failed swap inside retakeHeldLease aborts state.lost with the reason
    const swapLost = new AbortController();
    const swapErr = new Error("swap boom");
    const swapFail = makeTaking({
      repository: {
        release: vi.fn().mockResolvedValue(undefined),
        acquire: vi.fn().mockRejectedValue(swapErr),
        treeGoneOf: vi.fn().mockResolvedValue(undefined),
      },
    });
    await expect(
      retakeHeldLease({
        repository: swapFail.repository,
        taking: swapFail,
        tree: TREE,
        clock: CLOCK,
        take: undefined,
        turns: TURNS,
        lost: swapLost,
        stopped: new AbortController(),
        forgetHolder: vi.fn(),
        current: () => LEASE,
        clearCurrent: vi.fn(),
        onApplied: vi.fn(),
      }),
    ).rejects.toBe(swapErr);
    expect(swapLost.signal.aborted).toBe(true);
    expect(swapLost.signal.reason).toBe(swapErr);

    const forgetHolder = vi.fn();
    const clearCurrent = vi.fn();
    const onApplied = vi.fn();
    const recordTakeover = vi.fn().mockResolvedValue(undefined);
    const takingEvents = makeTaking({
      events: {
        log: undefined,
        recording: Promise.resolve({ recordTakeover }),
      },
    });
    expect(
      await retakeHeldLease({
        repository: takingEvents.repository,
        taking: takingEvents,
        tree: TREE,
        clock: CLOCK,
        take: { reason: LeaseTakeoverReason.Recovered, isTakeover: true },
        turns: TURNS,
        lost: new AbortController(),
        stopped: new AbortController(),
        forgetHolder,
        current: () => LEASE,
        clearCurrent,
        onApplied,
      }),
    ).toBe(true);
    expect(forgetHolder).toHaveBeenCalledOnce();
    expect(clearCurrent).toHaveBeenCalledOnce();
    expect(onApplied).toHaveBeenCalledWith(NEXT_LEASE, expect.anything(), true);
    expect(recordTakeover).toHaveBeenCalledWith(
      takingEvents.events,
      expect.objectContaining({ reason: LeaseTakeoverReason.Recovered, token: NEXT_LEASE.token }),
    );
  });

  it("handles releaseHeldLease abandonment, stopped, ours/not-ours, and retire", async () => {
    const baseState = (over: Record<string, unknown> = {}) => ({
      taking: makeTaking(),
      tree: TREE,
      attempts: { settled: vi.fn().mockResolvedValue(true) },
      abandonment: { told: vi.fn().mockReturnValue(false) },
      waiting: { close: vi.fn().mockResolvedValue(undefined) },
      lost: new AbortController(),
      stopped: new AbortController(),
      reportsSettled: vi.fn().mockResolvedValue(undefined),
      leaving: Promise.resolve(),
      forgetHolder: vi.fn(),
      clearYielded: vi.fn(),
      current: () => LEASE,
      clearCurrent: vi.fn(),
      ...over,
    });

    const abandoned = baseState({ abandonment: { told: vi.fn().mockReturnValue(true) } });
    await releaseHeldLease(abandoned as never, false);
    expect(abandoned.stopped.signal.aborted).toBe(false);

    const alreadyStopped = new AbortController();
    alreadyStopped.abort();
    const sStopped = baseState({ stopped: alreadyStopped });
    await releaseHeldLease(sStopped as never, false);
    expect(sStopped.clearCurrent).not.toHaveBeenCalled();

    const notOurs = baseState({ attempts: { settled: vi.fn().mockResolvedValue(false) } });
    await releaseHeldLease(notOurs as never, false);
    expect(notOurs.waiting.close).toHaveBeenCalledExactlyOnceWith(false);
    expect(notOurs.clearCurrent).not.toHaveBeenCalled();

    const lostCtrl = new AbortController();
    lostCtrl.abort();
    const lostState = baseState({ lost: lostCtrl });
    await releaseHeldLease(lostState as never, false);
    expect(lostState.waiting.close).toHaveBeenCalledExactlyOnceWith(false);

    const retire = vi.fn().mockResolvedValue(undefined);
    let reportDone = false;
    let leaveDone = false;
    let releaseReport: () => void = () => undefined;
    let releaseLeave: () => void = () => undefined;
    const toldSpy = vi.fn().mockReturnValue(false);
    const ours = baseState({
      abandonment: { told: toldSpy },
      reportsSettled: () =>
        new Promise<void>((r) => {
          releaseReport = () => {
            reportDone = true;
            r();
          };
        }),
      leaving: new Promise<void>((r) => {
        releaseLeave = () => {
          leaveDone = true;
          r();
        };
      }),
      taking: makeTaking({
        repository: {
          acquire: vi.fn().mockResolvedValue(NEXT_LEASE),
          release: vi.fn().mockResolvedValue(undefined),
          retire,
          renew: vi.fn().mockResolvedValue(20_000),
          recordLostHolder: vi.fn().mockResolvedValue(undefined),
          reclaim: vi.fn().mockResolvedValue(NEXT_LEASE),
          yield: vi.fn().mockResolvedValue(new Date(10_000)),
          treeGoneOf: vi.fn().mockResolvedValue(undefined),
        },
      }),
    });
    const releasing = releaseHeldLease(ours as never, true);
    await Promise.resolve();
    expect(reportDone).toBe(false);
    expect(leaveDone).toBe(false);
    releaseReport();
    releaseLeave();
    await releasing;
    expect(reportDone).toBe(true);
    expect(leaveDone).toBe(true);
    expect(toldSpy).toHaveBeenCalledWith(undefined, {
      executionId: TREE.rootExecutionId,
      tenantId: TREE.tenantId,
      token: LEASE.token,
    });
    expect(ours.stopped.signal.aborted).toBe(true);
    expect(ours.forgetHolder).toHaveBeenCalledOnce();
    expect(ours.clearYielded).toHaveBeenCalledOnce();
    expect(ours.waiting.close).toHaveBeenCalledExactlyOnceWith(true);
    expect(ours.clearCurrent).toHaveBeenCalledOnce();
    expect(retire).toHaveBeenCalledOnce();
  });
});

describe("lease-yield-ops and lease-renew-ops (#1852)", () => {
  it("yields and reclaims leases across all branches", async () => {
    const setWaiting = vi.fn();
    const waiting = asFixture<WaitingMark>({ set: setWaiting });
    const markYielded = vi.fn();
    const forgetHolder = vi.fn();
    const onLost = vi.fn();
    const yieldFn = vi.fn().mockResolvedValue(undefined);

    await yieldLeaseInStore({
      repository: { yield: yieldFn } as never,
      held: LEASE,
      waiting,
      isYieldedNow: true,
      markYielded,
      forgetHolder,
      onLost,
    });
    expect(markYielded).not.toHaveBeenCalled();

    await yieldLeaseInStore({
      repository: { yield: yieldFn } as never,
      held: LEASE,
      waiting,
      isYieldedNow: false,
      markYielded,
      forgetHolder,
      onLost,
    });
    expect(markYielded).toHaveBeenCalledOnce();
    expect(forgetHolder).toHaveBeenCalledOnce();
    expect(onLost).toHaveBeenCalledOnce();
    expect(setWaiting).toHaveBeenCalledWith(true, LEASE.token);

    const onLostErr = vi.fn();
    await yieldLeaseInStore({
      repository: { yield: vi.fn().mockRejectedValue(new Error("down")) } as never,
      held: LEASE,
      waiting,
      isYieldedNow: false,
      markYielded: vi.fn(),
      forgetHolder: vi.fn(),
      onLost: onLostErr,
    });
    expect(onLostErr).not.toHaveBeenCalled();

    const setCurrent = vi.fn();
    const onApplied = vi.fn();
    const reclaimTaking = makeTaking();
    await reclaimLeaseInStore({
      lease: {} as never,
      repository: reclaimTaking.repository,
      taking: reclaimTaking,
      clock: CLOCK,
      turns: TURNS,
      held: LEASE,
      isYieldedNow: false,
      leaseExecutionId: "exec-1",
      take: undefined,
      setCurrent,
      onLost: vi.fn(),
      onApplied,
    });
    expect(setCurrent).not.toHaveBeenCalled();

    const lostReclaim = vi.fn();
    const repoNone = {
      reclaim: vi.fn().mockResolvedValue(undefined),
      treeGoneOf: vi.fn().mockResolvedValue(undefined),
    } as never;
    await reclaimLeaseInStore({
      lease: {} as never,
      repository: repoNone,
      taking: makeTaking({ repository: repoNone }),
      clock: CLOCK,
      turns: TURNS,
      held: LEASE,
      isYieldedNow: true,
      leaseExecutionId: "exec-1",
      take: undefined,
      setCurrent,
      onLost: lostReclaim,
      onApplied,
    });
    expect(lostReclaim.mock.calls[0]?.[0]).toBeInstanceOf(ExecutionLeaseLostError);
    expect(setCurrent).not.toHaveBeenCalled();

    const repoOk = {
      reclaim: vi.fn().mockResolvedValue(NEXT_LEASE),
      treeGoneOf: vi.fn().mockResolvedValue(undefined),
    } as never;
    await reclaimLeaseInStore({
      lease: {} as never,
      repository: repoOk,
      taking: makeTaking({ repository: repoOk }),
      clock: CLOCK,
      turns: TURNS,
      held: LEASE,
      isYieldedNow: true,
      leaseExecutionId: "exec-1",
      take: undefined,
      setCurrent,
      onLost: vi.fn(),
      onApplied,
    });
    expect(setCurrent).toHaveBeenCalledExactlyOnceWith(NEXT_LEASE);
    expect(onApplied).toHaveBeenCalledOnce();
  });

  it("handles renewLeaseNow and renewLeaseInBackground across all branches", async () => {
    const word = { renewal: <T>(fn: () => Promise<T>) => fn() } as never;
    const lose = vi.fn();
    const settle = vi.fn();
    const fence = { lose, settle } as never;
    const check = vi.fn().mockResolvedValue(undefined);

    await renewLeaseNow({
      lease: {} as never,
      taking: makeTaking(),
      held: undefined,
      isYieldedNow: false,
      fence,
      checks: [check],
      word,
    });
    expect(lose).toHaveBeenCalledTimes(1);

    await renewLeaseNow({
      lease: {} as never,
      taking: makeTaking(),
      held: LEASE,
      isYieldedNow: true,
      fence,
      checks: [check],
      word,
    });
    expect(lose).toHaveBeenCalledTimes(2);

    const takingFail = makeTaking({
      repository: { renew: vi.fn().mockResolvedValue(undefined) },
    });
    await renewLeaseNow({
      lease: {} as never,
      taking: takingFail,
      held: LEASE,
      isYieldedNow: false,
      fence,
      checks: [check],
      word,
    });
    expect(lose).toHaveBeenCalledTimes(3);
    expect(settle).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(1);

    const checkBg = vi.fn().mockResolvedValue(undefined);
    const settleBg = vi.fn();
    const fenceBg = { lose: vi.fn(), settle: settleBg } as never;
    await renewLeaseInBackground({
      taking: makeTaking(),
      turns: TURNS,
      current: () => undefined,
      fence: fenceBg,
      checks: [checkBg],
      word,
    });
    expect(checkBg).toHaveBeenCalledTimes(1);
    expect(settleBg).not.toHaveBeenCalled();

    let cur: ExecutionLease | undefined = LEASE;
    const takingSwap = makeTaking({
      repository: {
        renew: vi.fn().mockImplementation(() => {
          cur = NEXT_LEASE;
          return Promise.resolve(new Date(20_000));
        }),
      },
    });
    await renewLeaseInBackground({
      taking: takingSwap,
      turns: TURNS,
      current: () => cur,
      fence: fenceBg,
      checks: [checkBg],
      word,
    });
    expect(settleBg).not.toHaveBeenCalled();

    await renewLeaseInBackground({
      taking: makeTaking({ repository: { renew: vi.fn().mockResolvedValue(undefined) } }),
      turns: TURNS,
      current: () => LEASE,
      fence: fenceBg,
      checks: [checkBg],
      word,
    });
    expect(settleBg).toHaveBeenCalledTimes(1);
    expect(checkBg).toHaveBeenCalledTimes(1);

    await renewLeaseInBackground({
      taking: makeTaking(),
      turns: TURNS,
      current: () => LEASE,
      fence: fenceBg,
      checks: [checkBg],
      word,
    });
    expect(checkBg).toHaveBeenCalledTimes(2);
  });
});
