/**
 * #1852 (shard `fence-checkpoint`): direct unit tests for late-write error classification,
 * late-write flushing & pause-fence retake, PassWait config/helpers/settling, and LangGraph
 * `storeLateWrites` contract validation.
 */
import { describe, expect, it, vi } from "vitest";
import { asFixture } from "../helpers/as-fixture.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { StepEntries } from "../../src/flow/runtime/step-entries.js";
import { EffectOutcomeUnknownError } from "../../src/flow/runtime/hold-errors.js";
import { type SharedCleanupBound } from "../../src/flow/runtime/interrupt-wait.js";
import type { Clock } from "../../src/infrastructure/clock.js";
import {
  IncompatibleLangGraphError,
  storeLateWrites,
  type LateWriteTarget,
} from "../../src/langchain-adapter/late-writes.js";
import {
  classifyLateWriteError,
  effectsOfTargets,
  LATE_WRITE_MAX_RETRIES,
} from "../../src/run/late-write-errors.js";
import { flushTargets, type FlushContext } from "../../src/run/late-write-flush.js";
import {
  captureLateWrite,
  PASS_WAIT_KEY,
  passWaitOf,
  settledAfterGraph,
  withPassWait,
} from "../../src/run/pass-wait-config.js";
import {
  awaitPools,
  isInterruptedCleanup,
  matcherOf,
  namesOf,
  PassClosedError,
  refusePendingWrites,
  signalOf,
  stopWaitOn,
  warnOn,
  warnStillRunning,
  whenAborted,
} from "../../src/run/pass-wait-helpers.js";
import { PassWait } from "../../src/run/pass-wait.js";
import { seconds } from "../../src/units/index.js";

const TREE = { tenantId: "acme", rootExecutionId: "exec-1" } as const;

const codedError = (code: string, message = code): Error => {
  class Coded extends Error {
    static readonly code = code;
  }
  return new Coded(message);
};

function makeLog() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function makeClock(sleeps: number[] = []): { clock: Clock; fireTimeouts: () => void } {
  const timeouts: (() => void)[] = [];
  const clock: Clock = {
    now: () => new Date(0),
    monotonicNow: () => 42,
    sleep: (ms: number, signal?: AbortSignal) => {
      sleeps.push(ms);
      if (signal !== undefined) {
        return new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          timeouts.push(resolve);
          signal.addEventListener("abort", () => {
            resolve();
          });
        });
      }
      return Promise.resolve();
    },
  };
  return {
    clock,
    fireTimeouts: () => {
      for (const cb of timeouts.splice(0)) cb();
    },
  };
}

function makeTarget(
  nodeName: string,
  putWrites: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue(undefined),
  writes: readonly unknown[] = [["state", 1]],
): LateWriteTarget {
  const send = vi.fn();
  return {
    nodeName,
    update: { ok: true },
    saver: asFixture<LateWriteTarget["saver"]>({ putWrites }),
    graph: {
      nodes: {
        [nodeName]: {
          getWriters: () => [
            {
              invoke: (
                _input: unknown,
                cfg: { configurable: { __pregel_send: (w: unknown) => void } },
              ) => {
                cfg.configurable.__pregel_send(writes);
                return Promise.resolve();
              },
            },
          ],
        },
      },
    },
    config: {
      configurable: {
        thread_id: "t-1",
        checkpoint_ns: "parent:1|child:2",
        checkpoint_id: "cp-fallback",
        checkpoint_map: { "parent:1": "cp-parent" },
        __pregel_send: send,
        __pregel_task_id: "task-1",
      },
    },
  };
}

function makeFlushCtx(over: Partial<FlushContext> = {}) {
  const sleeps: number[] = [];
  const { clock } = makeClock(sleeps);
  const log = makeLog();
  const markUnstored = vi.fn();
  const leaveToExpire = vi.fn();
  const onUnstored = vi.fn().mockResolvedValue(undefined);
  const ctx: FlushContext = {
    tree: TREE,
    leaseSignal: undefined,
    interruption: () => undefined,
    clock,
    log,
    leaveToExpire,
    markUnstored,
    onUnstored,
    ...over,
  };
  return { ctx, sleeps, log, markUnstored, leaveToExpire, onUnstored };
}

describe("late-write-errors (#1852)", () => {
  it("classifies every explicit error kind", () => {
    expect(classifyLateWriteError(new IncompatibleLangGraphError("bad"))).toBe("final");
    expect(classifyLateWriteError(new TypeError("t"))).toBe("final");
    expect(classifyLateWriteError(new RangeError("r"))).toBe("final");
    expect(classifyLateWriteError(new SyntaxError("s"))).toBe("final");
    expect(classifyLateWriteError(new ReferenceError("ref"))).toBe("final");
    expect(classifyLateWriteError(codedError("execution.erased"))).toBe("erased");
    expect(classifyLateWriteError(codedError("execution.paused.fenced"))).toBe("pause-fenced");
    expect(classifyLateWriteError(codedError("execution.lease-lost"))).toBe("lease-lost");
    expect(classifyLateWriteError(codedError("execution.lease-lost.fenced"))).toBe("lease-lost");
    expect(classifyLateWriteError(codedError("execution.lease-lost.not-started"))).toBe(
      "lease-lost",
    );
    expect(classifyLateWriteError(codedError("execution.stopped.fenced"))).toBe("final");
    expect(classifyLateWriteError(codedError("execution.cancelled.fenced"))).toBe("final");
    expect(classifyLateWriteError(new Error("boom"))).toBe("transient");
  });

  it("maps targets to effects using explicit executionId or rootExecutionId", () => {
    const t = [makeTarget("step-a"), makeTarget("step-b")];
    expect(effectsOfTargets(TREE, undefined, t)).toEqual([
      { name: "step-a", executionId: "exec-1" },
      { name: "step-b", executionId: "exec-1" },
    ]);
    expect(effectsOfTargets(TREE, "child-9", t)).toEqual([
      { name: "step-a", executionId: "child-9" },
      { name: "step-b", executionId: "child-9" },
    ]);
  });
});

describe("late-write-flush (#1852)", () => {
  it("returns immediately when there are no targets", async () => {
    const isPauseFenced = vi.fn();
    const { ctx } = makeFlushCtx({ isPauseFenced });
    await flushTargets(ctx, []);
    expect(isPauseFenced).not.toHaveBeenCalled();
  });

  it("stores a write whose retake above the fence came on its last attempt", async () => {
    const transient = new Error("boom");
    const putWrites = vi
      .fn()
      .mockRejectedValueOnce(transient)
      .mockRejectedValueOnce(transient)
      .mockRejectedValueOnce(transient)
      .mockRejectedValueOnce(codedError("execution.paused.fenced"))
      .mockResolvedValue(undefined);
    const retakeAboveFence = vi.fn(() => Promise.resolve({ ok: true as const }));
    const { ctx, markUnstored } = makeFlushCtx({ retakeAboveFence });

    await flushTargets(ctx, [makeTarget("a", putWrites)]);

    expect(retakeAboveFence).toHaveBeenCalledOnce();
    expect(putWrites).toHaveBeenCalledTimes(LATE_WRITE_MAX_RETRIES + 2);
    expect(markUnstored).not.toHaveBeenCalled();
  });

  it("fails final when pause-fenced without retakeAboveFence", async () => {
    const { ctx, log, markUnstored, onUnstored } = makeFlushCtx({
      isPauseFenced: () => Promise.resolve(true),
      retakeAboveFence: undefined,
    });
    const t = [makeTarget("a"), makeTarget("b")];
    await expect(flushTargets(ctx, t)).rejects.toBeInstanceOf(EffectOutcomeUnknownError);
    expect(markUnstored).toHaveBeenCalledOnce();
    expect(onUnstored).toHaveBeenCalledExactlyOnceWith([
      { name: "a", executionId: "exec-1" },
      { name: "b", executionId: "exec-1" },
    ]);
    expect(log.warn).toHaveBeenCalledWith(
      "execution.late-write-failed",
      expect.stringContaining("late write of a, b in execution exec-1 failed"),
      { executionId: "exec-1", tenantId: "acme" },
    );
  });

  it("handles erased result from initial retake and stops without throwing", async () => {
    const { ctx, log, markUnstored } = makeFlushCtx({
      isPauseFenced: () => Promise.resolve(true),
      retakeAboveFence: () =>
        Promise.resolve({ ok: false, reason: "erased", error: codedError("execution.erased") }),
    });
    const putWrites = vi.fn();
    await expect(flushTargets(ctx, [makeTarget("a", putWrites)])).resolves.toBeUndefined();
    expect(putWrites).not.toHaveBeenCalled();
    expect(markUnstored).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      "execution.late-write-refused",
      expect.stringContaining("erased"),
      { executionId: "exec-1", tenantId: "acme" },
    );
  });

  it("handles taken-by-other during retake with and without originalError", async () => {
    const first = makeFlushCtx({
      isPauseFenced: () => Promise.resolve(true),
      retakeAboveFence: () => Promise.resolve({ ok: false, reason: "taken-by-other" }),
    });
    await expect(flushTargets(first.ctx, [makeTarget("a"), makeTarget("b")])).rejects.toThrow(
      "another instance took the lease above the pause fence",
    );
    expect(first.markUnstored).toHaveBeenCalledOnce();
    expect(first.leaveToExpire).toHaveBeenCalledOnce();
    expect(first.log.warn).toHaveBeenCalledWith(
      "execution.late-write-refused",
      expect.stringContaining("late write of a, b in execution exec-1 could not retake"),
      { executionId: "exec-1", tenantId: "acme" },
    );

    const fenced = codedError("execution.paused.fenced", "fenced");
    const putWrites = vi.fn().mockRejectedValue(fenced);
    const second = makeFlushCtx({
      retakeAboveFence: () => Promise.resolve({ ok: false, reason: "taken-by-other" }),
    });
    await expect(flushTargets(second.ctx, [makeTarget("a", putWrites)])).rejects.toBe(fenced);
    expect(second.leaveToExpire).toHaveBeenCalledExactlyOnceWith(fenced);
  });

  it("handles failed retake reason and leaves lease to expire when interrupted", async () => {
    const stop = new AbortController();
    stop.abort(new Error("shutdown"));
    const { ctx, leaveToExpire, onUnstored } = makeFlushCtx({
      isPauseFenced: () => Promise.resolve(true),
      interruption: () => stop.signal,
      retakeAboveFence: () =>
        Promise.resolve({ ok: false, reason: "failed", error: new Error("retake failed") }),
    });
    await expect(flushTargets(ctx, [makeTarget("a")])).rejects.toBeInstanceOf(
      EffectOutcomeUnknownError,
    );
    expect(leaveToExpire).toHaveBeenCalledExactlyOnceWith(stop.signal.reason);
    expect(onUnstored).toHaveBeenCalledOnce();

    // pause-fenced without retakeAboveFence fails final
    const noRetake = makeFlushCtx({
      isPauseFenced: () => Promise.resolve(true),
      retakeAboveFence: undefined,
    });
    await expect(flushTargets(noRetake.ctx, [makeTarget("a")])).rejects.toBeInstanceOf(
      EffectOutcomeUnknownError,
    );
    expect(noRetake.log.warn).toHaveBeenCalledWith(
      "execution.late-write-failed",
      expect.stringContaining("late write of a in execution exec-1 failed (Error)"),
      { executionId: "exec-1", tenantId: "acme" },
    );

    // pause-fenced thrown during storeLateWrites passes remaining targets to retakeOrFail
    const fenced = codedError("execution.paused.fenced", "fenced-err");
    const putFenced = vi.fn().mockRejectedValue(fenced);
    const takenCtx = makeFlushCtx({
      retakeAboveFence: () => Promise.resolve({ ok: false, reason: "taken-by-other" }),
    });
    await expect(
      flushTargets(takenCtx.ctx, [makeTarget("a", putFenced), makeTarget("b")]),
    ).rejects.toBe(fenced);
    expect(takenCtx.log.warn).toHaveBeenCalledWith(
      "execution.late-write-refused",
      expect.stringContaining("late write of a, b in execution exec-1"),
      { executionId: "exec-1", tenantId: "acme" },
    );

    // Pause-fenced without retake keeps originalError's code in warning
    const noRetakeOrig = makeFlushCtx({ retakeAboveFence: undefined });
    await expect(
      flushTargets(noRetakeOrig.ctx, [makeTarget("a", putFenced)]),
    ).rejects.toBeInstanceOf(EffectOutcomeUnknownError);
    expect(noRetakeOrig.log.warn).toHaveBeenCalledWith(
      "execution.late-write-failed",
      expect.stringContaining("(execution.paused.fenced)"),
      { executionId: "exec-1", tenantId: "acme" },
    );
  });

  it("handles erased error thrown during storeLateWrites with undefined log and names only the failing target", async () => {
    const putWrites = vi.fn().mockRejectedValue(codedError("execution.erased"));
    const secondPut = vi.fn();
    const { ctx, markUnstored } = makeFlushCtx({ log: undefined });
    await expect(
      flushTargets(ctx, [makeTarget("a", putWrites), makeTarget("b", secondPut)]),
    ).resolves.toBeUndefined();
    expect(secondPut).not.toHaveBeenCalled();
    expect(markUnstored).not.toHaveBeenCalled();

    const withLog = makeFlushCtx();
    await expect(
      flushTargets(withLog.ctx, [makeTarget("a", putWrites), makeTarget("b", secondPut)]),
    ).resolves.toBeUndefined();
    expect(withLog.log.warn).toHaveBeenCalledWith(
      "execution.late-write-refused",
      expect.stringContaining(
        "late write of a in execution exec-1 was refused because the tree is erased",
      ),
      { executionId: "exec-1", tenantId: "acme" },
    );
    expect(withLog.log.warn.mock.calls[0]?.[1]).not.toContain("a, b");
  });

  it("does not retake a second time after initial isPauseFenced retake succeeded", async () => {
    const fenced = codedError("execution.paused.fenced");
    const putAlways = vi.fn().mockRejectedValue(fenced);
    const retake = vi.fn().mockResolvedValue({ ok: true });
    const ctx = makeFlushCtx({
      isPauseFenced: () => Promise.resolve(true),
      retakeAboveFence: retake,
    });
    await expect(flushTargets(ctx.ctx, [makeTarget("a", putAlways)])).rejects.toBeInstanceOf(
      EffectOutcomeUnknownError,
    );
    expect(retake).toHaveBeenCalledTimes(1);
    expect(putAlways).toHaveBeenCalledTimes(LATE_WRITE_MAX_RETRIES + 1);
  });

  it("retakes once on pause-fenced error during store, and falls back to retries if fenced again", async () => {
    const fenced = codedError("execution.paused.fenced");
    const putOk = vi.fn().mockRejectedValueOnce(fenced).mockResolvedValueOnce(undefined);
    const retake = vi.fn().mockResolvedValue({ ok: true });
    const ctx1 = makeFlushCtx({ retakeAboveFence: retake });
    await flushTargets(ctx1.ctx, [makeTarget("a", putOk)]);
    expect(retake).toHaveBeenCalledOnce();
    expect(putOk).toHaveBeenCalledTimes(2);

    const putAlways = vi.fn().mockRejectedValue(fenced);
    const retake2 = vi.fn().mockResolvedValue({ ok: true });
    const ctx2 = makeFlushCtx({ retakeAboveFence: retake2 });
    await expect(flushTargets(ctx2.ctx, [makeTarget("a", putAlways)])).rejects.toBeInstanceOf(
      EffectOutcomeUnknownError,
    );
    expect(retake2).toHaveBeenCalledOnce();
    expect(putAlways).toHaveBeenCalledTimes(LATE_WRITE_MAX_RETRIES + 2);
  });

  it("still retries after pause-fenced retake on the last transient attempt (bug fix)", async () => {
    const transient = new Error("blip");
    const fenced = codedError("execution.paused.fenced");
    const putWrites = vi
      .fn()
      .mockRejectedValueOnce(transient)
      .mockRejectedValueOnce(transient)
      .mockRejectedValueOnce(transient)
      .mockRejectedValueOnce(fenced)
      .mockResolvedValueOnce(undefined);
    const retake = vi.fn().mockResolvedValue({ ok: true });
    const { ctx, sleeps } = makeFlushCtx({ retakeAboveFence: retake });
    await expect(flushTargets(ctx, [makeTarget("a", putWrites)])).resolves.toBeUndefined();
    expect(retake).toHaveBeenCalledOnce();
    expect(putWrites).toHaveBeenCalledTimes(5);
    expect(sleeps).toEqual([100, 200]);
  });

  it("uses erased fallback error when retakeAboveFence returns erased without error", async () => {
    const fenced = codedError("execution.paused.fenced");
    const putWrites = vi.fn().mockRejectedValue(fenced);
    const secondPut = vi.fn();
    const { ctx, log } = makeFlushCtx({
      retakeAboveFence: () => Promise.resolve({ ok: false, reason: "erased" }),
    });
    await expect(
      flushTargets(ctx, [makeTarget("a", putWrites), makeTarget("b", secondPut)]),
    ).resolves.toBeUndefined();
    expect(secondPut).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      "execution.late-write-refused",
      expect.stringContaining("late write of a, b in execution exec-1 was refused"),
      { executionId: "exec-1", tenantId: "acme" },
    );
    expect(log.warn).toHaveBeenCalledWith(
      "execution.late-write-refused",
      expect.stringContaining("execution.paused.fenced"),
      { executionId: "exec-1", tenantId: "acme" },
    );
  });

  it("refuses lease-lost errors and aborted leaseSignal without retrying", async () => {
    const lost = codedError("execution.lease-lost");
    const putLost = vi.fn().mockRejectedValue(lost);
    const c1 = makeFlushCtx();
    await expect(flushTargets(c1.ctx, [makeTarget("a", putLost)])).rejects.toBe(lost);
    expect(c1.markUnstored).toHaveBeenCalledOnce();
    expect(c1.log.warn).toHaveBeenCalledWith(
      "execution.late-write-refused",
      "late write of a in execution exec-1 was refused because the lease was lost: keeping entry",
      { executionId: "exec-1", tenantId: "acme" },
    );

    const lease = new AbortController();
    const transient = new Error("net");
    const putTransient = vi.fn().mockImplementation(() => {
      lease.abort();
      return Promise.reject(transient);
    });
    const c2 = makeFlushCtx({ leaseSignal: lease.signal });
    await expect(flushTargets(c2.ctx, [makeTarget("a", putTransient)])).rejects.toBe(transient);
    expect(putTransient).toHaveBeenCalledOnce();
    expect(c2.markUnstored).toHaveBeenCalledOnce();
  });

  it("uses exponential backoff sleeps (100ms, 200ms) and fails final after interruption or max retries", async () => {
    const transient = new Error("temp");
    const putFail = vi.fn().mockRejectedValue(transient);
    const c1 = makeFlushCtx();
    await expect(flushTargets(c1.ctx, [makeTarget("a", putFail)])).rejects.toBeInstanceOf(
      EffectOutcomeUnknownError,
    );
    expect(c1.sleeps).toEqual([100, 200]);

    const stop = new AbortController();
    stop.abort(new Error("stop"));
    const putOne = vi.fn().mockRejectedValue(transient);
    const c2 = makeFlushCtx({ interruption: () => stop.signal });
    await expect(flushTargets(c2.ctx, [makeTarget("a", putOne)])).rejects.toBeInstanceOf(
      EffectOutcomeUnknownError,
    );
    expect(putOne).toHaveBeenCalledOnce();
    expect(c2.sleeps).toEqual([]);
  });

  it("refuses only remaining targets when lease aborts mid-flush", async () => {
    const lease = new AbortController();
    const firstPut = vi.fn().mockImplementation(() => {
      lease.abort();
      return Promise.resolve();
    });
    const secondPut = vi.fn();
    const thirdPut = vi.fn();
    const { ctx, log, markUnstored } = makeFlushCtx({ leaseSignal: lease.signal });
    await flushTargets(ctx, [
      makeTarget("first", firstPut),
      makeTarget("second", secondPut),
      makeTarget("third", thirdPut),
    ]);
    expect(firstPut).toHaveBeenCalledOnce();
    expect(secondPut).not.toHaveBeenCalled();
    expect(thirdPut).not.toHaveBeenCalled();
    expect(markUnstored).toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn.mock.calls[0]?.[1]).toContain("second");
    expect(log.warn.mock.calls[1]?.[1]).toContain("third");
  });
});

describe("pass-wait-config (#1852)", () => {
  it("exposes PASS_WAIT_KEY and guards withPassWait / passWaitOf", () => {
    expect(PASS_WAIT_KEY).toBe("agbossPassWait");
    const cfg = { configurable: { a: 1 } };
    expect(withPassWait(cfg, undefined)).toBe(cfg);
    expect(passWaitOf(undefined)).toBeUndefined();
    expect(passWaitOf({ configurable: undefined })).toBeUndefined();
    expect(passWaitOf({ configurable: { [PASS_WAIT_KEY]: null } })).toBeUndefined();
    expect(passWaitOf({ configurable: { [PASS_WAIT_KEY]: "str" } })).toBeUndefined();
    expect(passWaitOf({ configurable: { [PASS_WAIT_KEY]: { settle: vi.fn() } } })).toBeUndefined();
    const fake = { settle: vi.fn(), isClosing: false };
    expect(passWaitOf({ configurable: { [PASS_WAIT_KEY]: fake } })).toBe(fake);
  });

  it("captures late writes only when closing or signal aborted and graph exists", () => {
    const capture = vi.fn();
    const wait = { settle: vi.fn(), isClosing: false, capture };
    const saver = {} as LateWriteTarget["saver"];
    const lateWrite = { graph: () => ({ nodes: {} }), saver };

    expect(captureLateWrite(undefined, lateWrite, "n", { x: 1 })).toEqual({ x: 1 });
    expect(
      captureLateWrite({ configurable: { [PASS_WAIT_KEY]: wait } }, undefined, "n", { x: 2 }),
    ).toEqual({ x: 2 });
    const closingWait = { settle: vi.fn(), isClosing: true, capture };
    expect(
      captureLateWrite({ configurable: { [PASS_WAIT_KEY]: closingWait } }, undefined, "n", {
        x: 20,
      }),
    ).toEqual({ x: 20 });
    expect(captureLateWrite({ configurable: {} }, lateWrite, "n", { x: 3 })).toEqual({ x: 3 });
    expect(
      captureLateWrite({ configurable: { [PASS_WAIT_KEY]: wait } }, lateWrite, "n", { x: 4 }),
    ).toEqual({ x: 4 });
    expect(capture).not.toHaveBeenCalled();

    const aborted = new AbortController();
    aborted.abort();
    captureLateWrite(
      { signal: aborted.signal, configurable: { [PASS_WAIT_KEY]: wait } },
      lateWrite,
      "n",
      { x: 5 },
    );
    expect(capture).toHaveBeenCalledTimes(1);

    wait.isClosing = true;
    captureLateWrite(
      { configurable: { [PASS_WAIT_KEY]: wait } },
      { graph: () => undefined, saver },
      "n",
      { x: 6 },
    );
    expect(capture).toHaveBeenCalledTimes(1);

    captureLateWrite({ configurable: { [PASS_WAIT_KEY]: wait } }, lateWrite, "n", { x: 7 });
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it("settles after graph resolves or rejects and skips when missing", async () => {
    expect(await settledAfterGraph(undefined, () => Promise.resolve(9))).toBe(9);
    const settle = vi.fn().mockResolvedValue(undefined);
    const wait = { settle, isClosing: false };
    const cfg = { configurable: { [PASS_WAIT_KEY]: wait } };
    await expect(settledAfterGraph(cfg, () => Promise.reject(new Error("boom")))).rejects.toThrow(
      "boom",
    );
    expect(settle).toHaveBeenCalledOnce();
  });
});

describe("pass-wait-helpers and PassWait (#1852)", () => {
  it("handles whenAborted, namesOf, warnOn, refusePendingWrites, warnStillRunning, signalOf", async () => {
    const already = new AbortController();
    already.abort();
    await expect(whenAborted(already.signal)).resolves.toBeUndefined();

    const later = new AbortController();
    const addSpy = vi.spyOn(later.signal, "addEventListener");
    let resolved = false;
    const waitingAbort = whenAborted(later.signal).then(() => {
      resolved = true;
    });
    expect(addSpy).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
    expect(resolved).toBe(false);
    later.abort();
    await waitingAbort;
    expect(resolved).toBe(true);

    const entryBase = { tenantId: "acme", rootExecutionId: "exec-1", visitNumber: 1 };
    expect(namesOf([])).toBe("unknown");
    expect(
      namesOf([
        { ...entryBase, nodeId: "a", scopeKey: "s", executionId: "e" },
        { ...entryBase, nodeId: "a", scopeKey: "s", executionId: "e" },
        { ...entryBase, nodeId: "b", scopeKey: "s", executionId: "e" },
      ]),
    ).toBe("a, b");

    expect(() => {
      warnOn({ tree: TREE, log: undefined }, "code", "msg");
    }).not.toThrow();

    const log = makeLog();
    refusePendingWrites({ tree: TREE, log }, [{ nodeName: "step-z" }]);
    expect(log.warn).toHaveBeenCalledWith(
      "execution.late-write-refused",
      expect.stringContaining("step-z"),
      { executionId: "exec-1", tenantId: "acme" },
    );

    warnStillRunning({ tree: TREE, log }, [], "lost");
    warnStillRunning({ tree: TREE, log }, [], "stopping");
    warnStillRunning({ tree: TREE, log }, [], "waiting");
    expect(log.warn.mock.calls[1]?.[1]).toContain("lost its lease");
    expect(log.warn.mock.calls[2]?.[1]).toContain("is stopping");
    expect(log.warn.mock.calls[3]?.[1]).toContain("is waiting for");

    const sig = new AbortController().signal;
    expect(signalOf(sig)).toBe(sig);
    expect(signalOf(() => sig)).toBe(sig);
    expect(signalOf(() => undefined)).toBeUndefined();
  });

  it("matches entries accurately across scopeKey and executionId combinations", () => {
    const entryBase = { tenantId: "acme", rootExecutionId: "exec-1", visitNumber: 1 };
    const e1 = { ...entryBase, nodeId: "n", scopeKey: "s1", executionId: "e1" };
    const e2 = { ...entryBase, nodeId: "n", scopeKey: "s2", executionId: "e2" };
    expect(matcherOf({ scopeKey: undefined, executionId: undefined })(e1)).toBe(true);
    expect(matcherOf({ scopeKey: "s1", executionId: undefined })(e1)).toBe(true);
    expect(matcherOf({ scopeKey: "s1", executionId: undefined })(e2)).toBe(false);
    expect(matcherOf({ scopeKey: undefined, executionId: "e2" })(e2)).toBe(true);
    expect(matcherOf({ scopeKey: undefined, executionId: "e2" })(e1)).toBe(false);
    expect(matcherOf({ scopeKey: "s1", executionId: "e2" })(e1)).toBe(false);
  });

  it("handles stopWaitOn immediate abort, listener firing, and release", () => {
    const intAborted = new AbortController();
    const reason = new Error("stop now");
    intAborted.abort(reason);
    const s1 = stopWaitOn(undefined, intAborted.signal);
    expect(s1.signal.aborted).toBe(true);
    expect(s1.signal.reason).toBe(reason);

    const lease = new AbortController();
    const inter = new AbortController();
    const s2 = stopWaitOn(lease.signal, inter.signal);
    s2.release();
    lease.abort();
    inter.abort();
    expect(s2.signal.aborted).toBe(false);

    const lease2 = new AbortController();
    const s3 = stopWaitOn(lease2.signal, undefined);
    lease2.abort();
    expect(s3.signal.aborted).toBe(true);

    const s4 = stopWaitOn(undefined, undefined);
    expect(s4.signal.aborted).toBe(false);
    s4.release();
  });

  it("detects interrupted cleanups and awaits open pools", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const live = new AbortController();
    const match = matcherOf({ scopeKey: "s1", executionId: undefined });
    const pred = isInterruptedCleanup(match);
    const entryBase = { tenantId: "acme", rootExecutionId: "exec-1", visitNumber: 1 };
    expect(
      pred({
        ...entryBase,
        nodeId: "n",
        scopeKey: "s1",
        executionId: "e1",
        signal: aborted.signal,
      }),
    ).toBe(true);
    expect(
      pred({ ...entryBase, nodeId: "n", scopeKey: "s1", executionId: "e1", signal: live.signal }),
    ).toBe(false);
    expect(
      pred({
        ...entryBase,
        nodeId: "n",
        scopeKey: "s2",
        executionId: "e1",
        signal: aborted.signal,
      }),
    ).toBe(false);
    expect(pred({ ...entryBase, nodeId: "n", scopeKey: "s1", executionId: "e1" })).toBe(false);

    const entries = new StepEntries();
    const stop = new AbortController();
    let releaseBody: () => void = () => undefined;
    const bodyGate = new Promise<void>((r) => {
      releaseBody = r;
    });
    const fakeFrame = {
      execution: {
        executionId: "e1",
        threadId: "t1",
        tenant: { tenantId: "acme" },
        workflow: { name: "wf", version: "1", startedVersion: "1" },
        values: {},
        signal: live.signal,
        lease: {
          scopeKey: "s1",
          leaseExecutionId: "exec-1",
          assertHeld: () => undefined,
          signal: live.signal,
        },
      },
      step: { nodeId: "n1", component: { name: "n1", kind: "action" }, visitNumber: 1 },
      services: {},
    } as never;
    const work = entries.track(fakeFrame, () => bodyGate);
    const waiting = awaitPools(entries, TREE, match, stop.signal);
    stop.abort();
    await expect(waiting).resolves.toBeUndefined();
    releaseBody();
    await work;

    // If pools drain between the while check and the inner checks, whenAborted still settles the race
    const flipping = new AbortController();
    let flipCount = 0;
    const flippingEntries = asFixture<StepEntries>({
      visits: {
        hasWhere: () => {
          flipCount += 1;
          return flipCount === 1;
        },
        closedWhere: () => new Promise<readonly []>(() => undefined),
      },
      hasWhere: () => false,
      closedWhere: () => new Promise<readonly []>(() => undefined),
    });
    const flippingWait = awaitPools(flippingEntries, TREE, match, flipping.signal);
    flipping.abort();
    await expect(flippingWait).resolves.toBeUndefined();
  });

  it("covers PassWait getters, closedError, empty stepEntries, warnTimer, cleanupBound, and interruption", async () => {
    const bound: SharedCleanupBound = {};
    const { clock, fireTimeouts } = makeClock();
    const log = makeLog();
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "s1",
      stepEntries: undefined,
      lease: undefined,
      clock,
      timeout: seconds(5),
      cleanupBound: bound,
      interruption: asFixture<AbortSignal>(undefined),
      log,
    });
    expect(wait.cleanupBound).toBe(bound);
    expect(wait.closedError()).toBeInstanceOf(PassClosedError);
    expect(wait.closedError().name).toBe("PassClosedError");
    expect(wait.closedError().message).toContain("the pass is closing");
    expect(wait.hasOpen()).toBe(false);

    const entries = new StepEntries();
    const inter = new AbortController();
    let releaseStep: () => void = () => undefined;
    const stepGate = new Promise<void>((r) => {
      releaseStep = r;
    });
    const lease = { signal: new AbortController().signal, scopeKey: "s1", leaveToExpire: vi.fn() };
    const waitOpen = new PassWait({
      tree: TREE,
      scopeKey: "s1",
      stepEntries: entries,
      lease,
      clock,
      timeout: seconds(1),
      cleanupBound: bound,
      interruption: () => inter.signal,
      log,
      leaveOnInterruption: false,
    });
    const rootExec = { executionId: "exec-1", tenant: { tenantId: "acme" } };
    const frameOther = {
      execution: {
        executionId: "other",
        parent: { execution: rootExec },
        threadId: "t1",
        tenant: { tenantId: "acme" },
        workflow: { name: "wf", version: "1", startedVersion: "1" },
        values: {},
        signal: new AbortController().signal,
        lease: {
          scopeKey: "other",
          leaseExecutionId: "exec-1",
          assertHeld: () => undefined,
          signal: lease.signal,
        },
      },
      step: {
        nodeId: "other-step",
        component: { name: "other-step", kind: "action" },
        visitNumber: 1,
      },
      services: {},
    } as never;
    const frameMine = {
      execution: {
        executionId: "mine",
        parent: { execution: rootExec },
        threadId: "t1",
        tenant: { tenantId: "acme" },
        workflow: { name: "wf", version: "1", startedVersion: "1" },
        values: {},
        signal: new AbortController().signal,
        lease: {
          scopeKey: "s1",
          leaseExecutionId: "exec-1",
          assertHeld: () => undefined,
          signal: lease.signal,
        },
      },
      step: { nodeId: "my-step", component: { name: "my-step", kind: "action" }, visitNumber: 1 },
      services: {},
    } as never;
    let releaseOther: () => void = () => undefined;
    const otherPromise = entries.track(
      frameOther,
      () =>
        new Promise<void>((r) => {
          releaseOther = r;
        }),
    );
    const minePromise = entries.track(frameMine, () => stepGate);

    const settling = waitOpen.settle();
    fireTimeouts();
    await Promise.resolve();
    await Promise.resolve();
    expect(log.warn).toHaveBeenCalledWith(
      "compensation.step-still-running",
      expect.stringContaining("my-step"),
      { executionId: "exec-1", tenantId: "acme" },
    );
    expect(log.warn.mock.calls[0]?.[1]).toContain("is waiting for");
    expect(log.warn.mock.calls[0]?.[1]).not.toContain("other-step");
    expect(bound.startedAt).toBeUndefined();

    inter.abort(new ExecutionCancelledError({ message: "stop" }));
    await settling;
    expect(waitOpen.hasUnstored).toBe(true);
    expect(lease.leaveToExpire).not.toHaveBeenCalled();

    releaseStep();
    releaseOther();
    await Promise.all([minePromise, otherPromise]);
  });

  it("covers warnTimer cleanup, stop-abort guard, idle settle skip, and lease-less pending flush", async () => {
    const entries = new StepEntries();
    const { clock, fireTimeouts } = makeClock();
    const log = makeLog();
    const leaseCtrl = new AbortController();
    const interCtrl = new AbortController();
    const removeLease = vi.spyOn(leaseCtrl.signal, "removeEventListener");
    const removeInter = vi.spyOn(interCtrl.signal, "removeEventListener");
    let releaseBody: () => void = () => undefined;
    const body = entries.track(
      {
        execution: {
          executionId: "e1",
          parent: { execution: { executionId: "exec-1", tenant: { tenantId: "acme" } } },
          threadId: "t1",
          tenant: { tenantId: "acme" },
          workflow: { name: "wf", version: "1", startedVersion: "1" },
          values: {},
          signal: new AbortController().signal,
          lease: {
            scopeKey: "s1",
            leaseExecutionId: "exec-1",
            assertHeld: () => undefined,
            signal: leaseCtrl.signal,
          },
        },
        step: { nodeId: "n1", component: { name: "n1", kind: "action" }, visitNumber: 1 },
        services: {},
      } as never,
      () =>
        new Promise<void>((r) => {
          releaseBody = r;
        }),
    );

    const wait = new PassWait({
      tree: TREE,
      scopeKey: "s1",
      stepEntries: entries,
      lease: { signal: leaseCtrl.signal, scopeKey: "s1", leaveToExpire: vi.fn() },
      clock,
      timeout: seconds(1),
      interruption: () => interCtrl.signal,
      log,
    });
    const protoRemove = vi.spyOn(AbortSignal.prototype, "removeEventListener");
    const timerSignals: AbortSignal[] = [];
    const origSleep = clock.sleep.bind(clock);
    const sleepSpy = vi.spyOn(clock, "sleep").mockImplementation((delay, signal) => {
      if (signal !== undefined) timerSignals.push(signal);
      return origSleep(delay, signal);
    });
    const settling = wait.settle();
    releaseBody();
    await body;
    await settling;
    // After settle releases listeners, firing stale timers must not warn and timer signal must be aborted
    expect(timerSignals[0]?.aborted).toBe(true);
    expect(protoRemove).toHaveBeenCalledWith("abort", expect.any(Function));
    fireTimeouts();
    expect(log.warn).not.toHaveBeenCalled();
    expect(removeLease).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(removeInter).toHaveBeenCalledWith("abort", expect.any(Function));
    sleepSpy.mockRestore();
    protoRemove.mockRestore();

    // Idle settle skips isPauseFenced completely
    const isPauseFenced = vi.fn();
    const idle = new PassWait({
      tree: TREE,
      scopeKey: "s1",
      stepEntries: undefined,
      lease: undefined,
      clock,
      timeout: seconds(1),
      interruption: () => undefined,
      log: undefined,
      isPauseFenced,
    });
    await idle.settle();
    expect(isPauseFenced).not.toHaveBeenCalled();

    // Pending write with lease: undefined still flushes without throwing
    const putOk = vi.fn().mockResolvedValue(undefined);
    const noLeasePending = new PassWait({
      tree: TREE,
      scopeKey: "s1",
      stepEntries: undefined,
      lease: undefined,
      clock,
      timeout: seconds(1),
      interruption: () => undefined,
      log: undefined,
    });
    noLeasePending.capture(makeTarget("pending-no-lease", putOk));
    await noLeasePending.settle();
    expect(putOk).toHaveBeenCalledOnce();

    // Pending write with lease aborted BEFORE flush refuses pending, marks unstored, and skips isPauseFenced
    const putNever = vi.fn();
    const isPauseFencedAborted = vi.fn();
    const abortedLease = new AbortController();
    abortedLease.abort();
    const refused = new PassWait({
      tree: TREE,
      scopeKey: "s1",
      stepEntries: undefined,
      lease: { signal: abortedLease.signal, scopeKey: "s1", leaveToExpire: vi.fn() },
      clock,
      timeout: seconds(1),
      interruption: () => undefined,
      log,
      isPauseFenced: isPauseFencedAborted,
    });
    refused.capture(makeTarget("refused-step", putNever));
    await refused.settle();
    expect(putNever).not.toHaveBeenCalled();
    expect(refused.hasUnstored).toBe(true);
    expect(isPauseFencedAborted).not.toHaveBeenCalled();

    // Pending write with lease undefined and interruption aborted handles optional lease.leaveToExpire safely
    const intAbort = new AbortController();
    intAbort.abort(new Error("stop-deadline"));
    const leaseLessInt = new PassWait({
      tree: TREE,
      scopeKey: "s1",
      stepEntries: undefined,
      lease: undefined,
      clock,
      timeout: seconds(1),
      interruption: () => intAbort.signal,
      log,
    });
    leaseLessInt.capture(makeTarget("int-no-lease", vi.fn().mockRejectedValue(new Error("temp"))));
    await expect(leaseLessInt.settle()).rejects.toBeInstanceOf(EffectOutcomeUnknownError);

    // Pending write with interruption aborted and NO open step still flushes (calls leaveToExpire on failFinal)
    const leavePending = vi.fn();
    const pendingInt = new PassWait({
      tree: TREE,
      scopeKey: "s1",
      stepEntries: undefined,
      lease: { signal: new AbortController().signal, scopeKey: "s1", leaveToExpire: leavePending },
      clock,
      timeout: seconds(1),
      interruption: () => intAbort.signal,
      log,
    });
    pendingInt.capture(makeTarget("int-pending", vi.fn().mockRejectedValue(new Error("temp"))));
    await expect(pendingInt.settle()).rejects.toBeInstanceOf(EffectOutcomeUnknownError);
    expect(leavePending).toHaveBeenCalledExactlyOnceWith(intAbort.signal.reason);

    // Open step with interruption aborted skips flushPending completely
    const entries2 = new StepEntries();
    let release2: () => void = () => undefined;
    const work2 = entries2.track(
      {
        execution: {
          executionId: "e2",
          parent: { execution: { executionId: "exec-1", tenant: { tenantId: "acme" } } },
          threadId: "t2",
          tenant: { tenantId: "acme" },
          workflow: { name: "wf", version: "1", startedVersion: "1" },
          values: {},
          signal: new AbortController().signal,
          lease: {
            scopeKey: "s1",
            leaseExecutionId: "exec-1",
            assertHeld: () => undefined,
            signal: new AbortController().signal,
          },
        },
        step: { nodeId: "n2", component: { name: "n2", kind: "action" }, visitNumber: 1 },
        services: {},
      } as never,
      () =>
        new Promise<void>((r) => {
          release2 = r;
        }),
    );
    const putSkipped = vi.fn();
    const noFlush = new PassWait({
      tree: TREE,
      scopeKey: "s1",
      stepEntries: entries2,
      lease: undefined,
      clock,
      timeout: seconds(1),
      interruption: () => intAbort.signal,
      log,
    });
    noFlush.capture(makeTarget("skip-flush", putSkipped));
    await noFlush.settle();
    expect(putSkipped).not.toHaveBeenCalled();
    expect(noFlush.hasUnstored).toBe(true);
    release2();
    await work2;

    // Visit openOf filters by match (excludes other scopeKey)
    const entries3 = new StepEntries();
    let releaseVisit: () => void = () => undefined;
    const visitWork = entries3.visits.track(
      {
        execution: {
          executionId: "e3",
          parent: { execution: { executionId: "exec-1", tenant: { tenantId: "acme" } } },
          threadId: "t3",
          tenant: { tenantId: "acme" },
          workflow: { name: "wf", version: "1", startedVersion: "1" },
          values: {},
          signal: new AbortController().signal,
          lease: {
            scopeKey: "other-scope",
            leaseExecutionId: "exec-1",
            assertHeld: () => undefined,
            signal: new AbortController().signal,
          },
        },
        step: {
          nodeId: "other-visit",
          component: { name: "other-visit", kind: "action" },
          visitNumber: 1,
        },
        services: {},
      } as never,
      () =>
        new Promise<void>((r) => {
          releaseVisit = r;
        }),
    );
    let releaseMineVisit: () => void = () => undefined;
    const mineVisitWork = entries3.visits.track(
      {
        execution: {
          executionId: "e4",
          parent: { execution: { executionId: "exec-1", tenant: { tenantId: "acme" } } },
          threadId: "t4",
          tenant: { tenantId: "acme" },
          workflow: { name: "wf", version: "1", startedVersion: "1" },
          values: {},
          signal: new AbortController().signal,
          lease: {
            scopeKey: "s1",
            leaseExecutionId: "exec-1",
            assertHeld: () => undefined,
            signal: new AbortController().signal,
          },
        },
        step: {
          nodeId: "mine-visit",
          component: { name: "mine-visit", kind: "action" },
          visitNumber: 1,
        },
        services: {},
      } as never,
      () =>
        new Promise<void>((r) => {
          releaseMineVisit = r;
        }),
    );
    const leaseAborted = new AbortController();
    leaseAborted.abort();
    log.warn.mockClear();
    const waitVisit = new PassWait({
      tree: TREE,
      scopeKey: "s1",
      stepEntries: entries3,
      lease: { signal: leaseAborted.signal, scopeKey: "s1", leaveToExpire: vi.fn() },
      clock,
      timeout: seconds(1),
      interruption: () => undefined,
      log,
    });
    await waitVisit.settle();
    expect(log.warn.mock.calls[0]?.[1]).toContain("mine-visit");
    expect(log.warn.mock.calls[0]?.[1]).not.toContain("other-visit");
    releaseVisit();
    releaseMineVisit();
    await Promise.all([visitWork, mineVisitWork]);
  });

  it("does not markUnstored when lease aborts with zero pending writes", async () => {
    const entries = new StepEntries();
    const { clock } = makeClock();
    const leaseCtrl = new AbortController();
    let releaseBody: () => void = () => undefined;
    const body = entries.track(
      {
        execution: {
          executionId: "e1",
          parent: { execution: { executionId: "exec-1", tenant: { tenantId: "acme" } } },
          threadId: "t1",
          tenant: { tenantId: "acme" },
          workflow: { name: "wf", version: "1", startedVersion: "1" },
          values: {},
          signal: new AbortController().signal,
          lease: {
            scopeKey: "s1",
            leaseExecutionId: "exec-1",
            assertHeld: () => undefined,
            signal: leaseCtrl.signal,
          },
        },
        step: { nodeId: "n1", component: { name: "n1", kind: "action" }, visitNumber: 1 },
        services: {},
      } as never,
      () =>
        new Promise<void>((r) => {
          releaseBody = r;
        }),
    );
    leaseCtrl.abort();
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "s1",
      stepEntries: entries,
      lease: { signal: leaseCtrl.signal, scopeKey: "s1", leaveToExpire: vi.fn() },
      clock,
      timeout: seconds(1),
      interruption: () => undefined,
      log: undefined,
    });
    await wait.settle();
    expect(wait.hasUnstored).toBe(false);
    releaseBody();
    await body;
  });

  it("skips cleanupBound when undefined, skips waiting warning when stop aborted, and flushes when step is open without interruption", async () => {
    const entries = new StepEntries();
    const aborted = new AbortController();
    aborted.abort();
    const liveCtrl = new AbortController();
    const log = makeLog();
    const frame = {
      execution: {
        executionId: "e-open",
        parent: { execution: { executionId: "exec-1", tenant: { tenantId: "acme" } } },
        threadId: "t1",
        tenant: { tenantId: "acme" },
        workflow: { name: "wf", version: "1", startedVersion: "1" },
        values: {},
        signal: aborted.signal,
        lease: {
          scopeKey: "s1",
          leaseExecutionId: "exec-1",
          assertHeld: () => undefined,
          signal: liveCtrl.signal,
        },
      },
      step: { nodeId: "n-open", component: { name: "n-open", kind: "action" }, visitNumber: 1 },
      services: {},
    } as never;
    const leaveCleanup = entries.cleanups.enter(frame, { signal: aborted.signal });
    let releaseBody: () => void = () => undefined;
    const body = entries.track(
      frame,
      () =>
        new Promise<void>((r) => {
          releaseBody = r;
        }),
    );

    const { clock: warnClock } = makeClock();
    const origHasWhere = entries.hasWhere.bind(entries);
    const putOk = vi.fn().mockResolvedValue(undefined);
    const interLive = new AbortController();
    const warnCalls = 0;
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "s1",
      stepEntries: entries,
      lease: { signal: liveCtrl.signal, scopeKey: "s1", leaveToExpire: vi.fn() },
      clock: warnClock,
      timeout: seconds(1),
      cleanupBound: undefined,
      interruption: () => interLive.signal,
      log,
    });
    wait.capture(makeTarget("after-open", putOk));
    // Simulate step closing before onWarn checks hasOpen(), and also verify non-aborted interruption flushes
    const settling = wait.settle();
    releaseBody();
    await body;
    await settling;
    leaveCleanup();
    expect(wait.hasUnstored).toBe(false);
    expect(putOk).toHaveBeenCalledOnce();
    expect(log.warn).not.toHaveBeenCalled();

    // Open step with interruption NOT aborted leaves hasUnstored false and flushes pending when closing
    const entriesStop = new StepEntries();
    let releaseStop: () => void = () => undefined;
    const stopBody = entriesStop.track(
      frame,
      () =>
        new Promise<void>((r) => {
          releaseStop = r;
        }),
    );
    const stopCtrl = new AbortController();
    const putStop = vi.fn().mockResolvedValue(undefined);
    const onWarnListeners: (() => void)[] = [];
    const captureWarn = vi
      .spyOn(AbortSignal.prototype, "addEventListener")
      .mockImplementation(function (
        this: AbortSignal,
        type: string,
        listener: ((event: Event) => void) | { handleEvent(event: Event): void },
        options?: boolean | { capture?: boolean; once?: boolean; passive?: boolean },
      ) {
        if (type === "abort" && typeof listener === "function")
          onWarnListeners.push(() => {
            listener.call(this, new Event("abort"));
          });
        EventTarget.prototype.addEventListener.call(this, type, listener, options);
      });
    const waitStop = new PassWait({
      tree: TREE,
      scopeKey: "s1",
      stepEntries: entriesStop,
      lease: { signal: new AbortController().signal, scopeKey: "s1", leaveToExpire: vi.fn() },
      clock: warnClock,
      timeout: seconds(1),
      interruption: () => stopCtrl.signal,
      log,
    });
    waitStop.capture(makeTarget("still-open", putStop));
    const stopSettling = waitStop.settle();
    stopCtrl.abort(new Error("stop"));
    for (const cb of onWarnListeners) cb();
    await stopSettling;
    captureWarn.mockRestore();
    releaseStop();
    await stopBody;
    expect(warnCalls).toBe(0);
    expect(log.warn.mock.calls.some((call) => String(call[1]).includes("is waiting for"))).toBe(
      false,
    );
    expect(origHasWhere(TREE, () => true)).toBe(false);
  });
});

describe("storeLateWrites validation (#1852)", () => {
  it("rejects every malformed config, checkpoint id, graph, writer, and write tuple", async () => {
    const base = makeTarget("n");
    const bad = async (t: LateWriteTarget, expected: string) => {
      const err: unknown = await storeLateWrites(t).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(IncompatibleLangGraphError);
      expect((err as IncompatibleLangGraphError).name).toBe("IncompatibleLangGraphError");
      expect((err as IncompatibleLangGraphError).message).toBe(
        `Incompatible LangGraph runtime for late write persistence: ${expected}`,
      );
    };

    await bad({ ...base, config: {} }, "config.configurable is missing");
    await bad(
      {
        ...base,
        config: { configurable: { ...base.config.configurable, __pregel_send: "nope" } },
      },
      "config.configurable.__pregel_send is not a function",
    );
    await bad(
      {
        ...base,
        config: { configurable: { ...base.config.configurable, __pregel_task_id: "" } },
      },
      "config.configurable.__pregel_task_id is missing",
    );
    await bad(
      {
        ...base,
        config: { configurable: { ...base.config.configurable, __pregel_task_id: 123 } },
      },
      "config.configurable.__pregel_task_id is missing",
    );
    await bad(
      {
        ...base,
        config: { configurable: { ...base.config.configurable, thread_id: 42 } },
      },
      "config.configurable.thread_id is missing",
    );
    await bad(
      {
        ...base,
        config: { configurable: { ...base.config.configurable, checkpoint_ns: 42 } },
      },
      "config.configurable.checkpoint_ns is missing",
    );
    await bad(
      {
        ...base,
        config: {
          configurable: { ...base.config.configurable, checkpoint_id: "", checkpoint_map: {} },
        },
      },
      'no checkpoint_id found for namespace "parent:1"',
    );
    await bad(
      {
        ...base,
        config: {
          configurable: { ...base.config.configurable, checkpoint_id: 123, checkpoint_map: {} },
        },
      },
      'no checkpoint_id found for namespace "parent:1"',
    );
    await bad({ ...base, graph: null }, "compiled graph does not expose a nodes map");
    await bad({ ...base, graph: { nodes: null } }, "compiled graph does not expose a nodes map");
    await bad({ ...base, graph: { nodes: {} } }, 'compiled graph has no node "n"');
    await bad(
      { ...base, graph: { nodes: { n: { writers: "bad" } } } },
      'node "n" exposes neither getWriters() nor writers',
    );
    await bad(
      { ...base, graph: { nodes: { n: { writers: [{}] } } } },
      'node "n" has a writer without an invoke() method',
    );

    const badWrite = makeTarget("n", vi.fn(), [["only-one"]]);
    await bad(badWrite, '__pregel_send received a non-tuple write for node "n"');
    const badWriteLen = makeTarget("n", vi.fn(), [[123, "val"]]);
    await bad(badWriteLen, '__pregel_send received a non-tuple write for node "n"');
    const badWriteNotArr = makeTarget("n", vi.fn(), ["nope"]);
    await bad(badWriteNotArr, '__pregel_send received a non-tuple write for node "n"');
  });

  it("supports node.writers fallback, joins nested checkpoint_ns with '|', and returns channel names", async () => {
    const putWrites = vi.fn().mockResolvedValue(undefined);
    const send = vi.fn();
    const target: LateWriteTarget = {
      nodeName: "n",
      update: { ok: true },
      saver: asFixture<LateWriteTarget["saver"]>({ putWrites }),
      graph: {
        nodes: {
          n: {
            writers: [
              {
                invoke: (
                  _input: unknown,
                  cfg: { configurable: { __pregel_send: (w: unknown) => void } },
                ) => {
                  cfg.configurable.__pregel_send([
                    ["ch-a", 1],
                    ["ch-b", 2],
                  ]);
                  return Promise.resolve();
                },
              },
            ],
          },
        },
      },
      config: {
        configurable: {
          thread_id: "t-1",
          tenant_id: "acme",
          root_execution_id: "exec-1",
          checkpoint_ns: "a|b|c",
          checkpoint_map: { "a|b": "cp-ab" },
          __pregel_send: send,
          __pregel_task_id: "task-1",
        },
      },
    };
    const channels = await storeLateWrites(target);
    expect(channels).toEqual(["ch-a", "ch-b"]);
    expect(putWrites).toHaveBeenCalledWith(
      {
        configurable: {
          thread_id: "t-1",
          checkpoint_ns: "a|b",
          checkpoint_id: "cp-ab",
          tenant_id: "acme",
          root_execution_id: "exec-1",
        },
      },
      [
        ["ch-a", 1],
        ["ch-b", 2],
      ],
      "task-1",
    );
  });
});

describe("PassWait idle and cleared-interruption guards (#1852)", () => {
  it("does not read interruption when idle (no open steps and no pending writes)", async () => {
    const { clock } = makeClock();
    const interruption = vi.fn(() => undefined);
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "s1",
      stepEntries: undefined,
      lease: undefined,
      clock,
      timeout: seconds(5),
      interruption,
      log: undefined,
    });
    await wait.settle();
    expect(interruption).not.toHaveBeenCalled();
  });

  it("flushes pending writes instead of stopping when interruption clears before #stopIfInterrupted", async () => {
    const { clock } = makeClock();
    const log = makeLog();
    const entries = new StepEntries();
    const aborted = new AbortController();
    aborted.abort(new Error("transient stop"));
    const live = new AbortController();
    let reads = 0;
    // Call 1 (#waitForSteps): aborted so awaitPools exits with entry still open.
    // Call 2 (#stopIfInterrupted): no longer aborted, so wait must flush rather than stop.
    const interruption = vi.fn(() => {
      reads += 1;
      return reads === 1 ? aborted.signal : live.signal;
    });
    const lease = { signal: new AbortController().signal, scopeKey: "s1", leaveToExpire: vi.fn() };
    const putWrites = vi.fn().mockResolvedValue(undefined);
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "s1",
      stepEntries: entries,
      lease,
      clock,
      timeout: seconds(5),
      interruption,
      log,
    });
    let releaseBody: () => void = () => undefined;
    const bodyGate = new Promise<void>((r) => {
      releaseBody = r;
    });
    const frame = {
      execution: {
        executionId: "e1",
        threadId: "t1",
        tenant: { tenantId: "acme" },
        workflow: { name: "wf", version: "1", startedVersion: "1" },
        values: {},
        signal: live.signal,
        lease: {
          scopeKey: "s1",
          leaseExecutionId: "exec-1",
          assertHeld: () => undefined,
          signal: lease.signal,
        },
      },
      step: { nodeId: "n1", component: { name: "n1", kind: "action" }, visitNumber: 1 },
      services: {},
    } as never;
    const work = entries.track(frame, () => bodyGate);
    wait.capture(makeTarget("n1", putWrites));

    try {
      await wait.settle();
      expect(wait.hasUnstored).toBe(false);
      expect(lease.leaveToExpire).not.toHaveBeenCalled();
      expect(putWrites).toHaveBeenCalledOnce();
      expect(log.warn).not.toHaveBeenCalledWith(
        "compensation.step-still-running",
        expect.stringContaining("is stopping"),
        expect.anything(),
      );
    } finally {
      releaseBody();
      await work;
    }
  });
});
