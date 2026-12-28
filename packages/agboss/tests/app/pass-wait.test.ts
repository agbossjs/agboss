/**
 * #1852: unit tests for `PassWait` — zero-cost fast path when no step is running, blocking new
 * steps while settling, warning after `compensationTimeout`, lease loss stops waiting without
 * writing, shutdown leaves the lease to expire, late write persistence, and held-stop ordering.
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { StepEntries } from "../../src/flow/runtime/step-entries.js";
import type { FrameSpec } from "../../src/flow/context/frame.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { MemorySaver, type RunnableConfig } from "../../src/langchain-adapter/index.js";
import type { Clock } from "../../src/infrastructure/clock.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { PassWait, settledAfterGraph, withPassWait } from "../../src/run/pass-wait.js";
import { cleanupsRan, type SharedCleanupBound } from "../../src/flow/runtime/interrupt-wait.js";
import { seconds } from "../../src/units/index.js";

const TREE = { tenantId: "default", rootExecutionId: "exec-1" } as const;

function makeFrame(scopeKey = "scope-1", nodeId = "pay-action"): FrameSpec {
  return {
    execution: {
      executionId: "exec-1",
      threadId: "thread-1",
      workflow: { name: "wf", version: "1.0.0", startedVersion: "1.0.0" },
      tenant: { tenantId: "default" },
      values: {},
      signal: new AbortController().signal,
      lease: {
        scopeKey,
        leaseExecutionId: "exec-1",
        assertHeld: () => undefined,
        signal: new AbortController().signal,
      },
    },
    step: { nodeId, component: { name: nodeId, kind: "action" }, visitNumber: 1 },
    services: {},
  } as never;
}

function makeFakeClock(): {
  clock: Clock;
  sleeps: number;
  timeouts: number;
  fireTimeouts: () => void;
} {
  const callbacks: (() => void)[] = [];
  const state = { sleeps: 0, timeouts: 0 };
  const clock: Clock = {
    now: () => new Date(0),
    sleep: (_ms: number, signal?: AbortSignal) => {
      state.sleeps += 1;
      return new Promise<void>((resolve) => {
        if (signal?.aborted === true) {
          resolve();
          return;
        }
        callbacks.push(resolve);
        signal?.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
      });
    },
    setTimeout: (cb: () => void) => {
      state.timeouts += 1;
      callbacks.push(cb);
      return callbacks.length;
    },
    clearTimeout: () => undefined,
  } as never;
  return {
    clock,
    get sleeps() {
      return state.sleeps;
    },
    get timeouts() {
      return state.timeouts;
    },
    fireTimeouts: () => {
      for (const cb of [...callbacks]) cb();
    },
  };
}

function makeLog(): { log: FrameworkLog; warnings: { code: string; message: string }[] } {
  const warnings: { code: string; message: string }[] = [];
  const log = {
    debug: () => undefined,
    info: () => undefined,
    warn: (code: string, message: string) => {
      warnings.push({ code, message });
    },
    error: () => undefined,
  } as never;
  return { log, warnings };
}

describe("#1852 PassWait unit guarantees", () => {
  it("fast path: zero reads, zero timers, zero renewals when no step is running", async () => {
    const stepEntries = new StepEntries();
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const findSpy = vi.spyOn(trees, "findByIdInTree");
    const fake = makeFakeClock();
    const { log, warnings } = makeLog();
    const lease = {
      signal: new AbortController().signal,
      scopeKey: "scope-1",
      leaveToExpire: vi.fn(),
    };
    const saver = new MemorySaver();
    const getTupleSpy = vi.spyOn(saver, "getTuple");
    const putWritesSpy = vi.spyOn(saver, "putWrites");
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "scope-1",
      stepEntries,
      lease,
      clock: fake.clock,
      timeout: seconds(15),
      interruption: new AbortController().signal,
      log,
    });

    const config = withPassWait({ configurable: { thread_id: "exec-1" } }, wait);
    const out = await settledAfterGraph(config, () => Promise.resolve("ok"));

    expect(out).toBe("ok");
    expect(wait.isClosing).toBe(true);
    expect(fake.sleeps).toBe(0);
    expect(fake.timeouts).toBe(0);
    expect(findSpy).not.toHaveBeenCalled();
    expect(getTupleSpy).not.toHaveBeenCalled();
    expect(putWritesSpy).not.toHaveBeenCalled();
    expect(lease.leaveToExpire).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });

  it("emits compensation.step-still-running naming the step after compensationTimeout without aborting the wait", async () => {
    const stepEntries = new StepEntries();
    const fake = makeFakeClock();
    const { log, warnings } = makeLog();
    const lease = {
      signal: new AbortController().signal,
      scopeKey: "scope-1",
      leaveToExpire: vi.fn(),
    };
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "scope-1",
      stepEntries,
      lease,
      clock: fake.clock,
      timeout: seconds(15),
      interruption: new AbortController().signal,
      log,
    });
    const leave = stepEntries.visits.enter(makeFrame("scope-1", "charge-action"));
    let resolved = false;
    const settling = wait.settle().then(() => {
      resolved = true;
    });

    await new Promise(setImmediate);
    expect(wait.isClosing).toBe(true);
    expect(resolved).toBe(false);
    expect(warnings).toEqual([]);

    fake.fireTimeouts();
    await new Promise(setImmediate);
    expect(resolved).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe("compensation.step-still-running");
    expect(warnings[0]?.message).toContain("charge-action");
    expect(warnings[0]?.message).toContain("effect-outcome-unknown");

    leave();
    await settling;
    expect(resolved).toBe(true);
    expect(lease.leaveToExpire).not.toHaveBeenCalled();
  });

  it("does not wait and stores nothing when the lease is already lost", async () => {
    const stepEntries = new StepEntries();
    const fake = makeFakeClock();
    const { log, warnings } = makeLog();
    const lost = new AbortController();
    lost.abort(new ExecutionCancelledError({ message: "lease lost" }));
    const lease = {
      signal: lost.signal,
      scopeKey: "scope-1",
      leaveToExpire: vi.fn(),
    };
    const putWrites = vi.fn(() => Promise.resolve());
    const saver = { putWrites } as never;
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "scope-1",
      stepEntries,
      lease,
      clock: fake.clock,
      timeout: seconds(15),
      interruption: new AbortController().signal,
      log,
    });
    const leave = stepEntries.visits.enter(makeFrame("scope-1", "pay-action"));
    wait.capture({
      graph: { nodes: { "pay-action": { writers: [{ invoke: () => Promise.resolve() }] } } },
      saver,
      nodeName: "pay-action",
      update: {},
      config: {
        configurable: {
          thread_id: "exec-1",
          checkpoint_ns: "pay:1|task",
          checkpoint_id: "cp-1",
          __pregel_task_id: "task-1",
          __pregel_send: () => undefined,
        },
      } as RunnableConfig,
    });

    await wait.settle();
    leave();

    expect(fake.timeouts).toBe(0);
    expect(putWrites).not.toHaveBeenCalled();
    expect(warnings.every((w) => w.message.includes("pay-action"))).toBe(true);
    expect(warnings.some((w) => w.message.includes("lost its lease"))).toBe(true);
    expect(warnings.some((w) => w.message.includes("refused"))).toBe(true);
  });

  it("leaves the lease to expire when shutdown interruption fires while a step still runs", async () => {
    const stepEntries = new StepEntries();
    const fake = makeFakeClock();
    const { log, warnings } = makeLog();
    const interruption = new AbortController();
    const lease = {
      signal: new AbortController().signal,
      scopeKey: "scope-1",
      leaveToExpire: vi.fn(),
    };
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "scope-1",
      stepEntries,
      lease,
      clock: fake.clock,
      timeout: seconds(15),
      interruption: interruption.signal,
      log,
    });
    const leave = stepEntries.visits.enter(makeFrame("scope-1", "hanging-action"));
    const settling = wait.settle();
    await new Promise(setImmediate);

    interruption.abort(new Error("shutdown timeout"));
    await settling;
    leave();

    expect(lease.leaveToExpire).toHaveBeenCalledTimes(1);
    expect(warnings.some((w) => w.message.includes("hanging-action"))).toBe(true);
    expect(warnings.some((w) => w.message.includes("expire"))).toBe(true);
  });

  it("waits for a running step and flushes its captured late write before resolving", async () => {
    const stepEntries = new StepEntries();
    const fake = makeFakeClock();
    const { log } = makeLog();
    const lease = {
      signal: new AbortController().signal,
      scopeKey: "scope-1",
      leaveToExpire: vi.fn(),
    };
    const written: unknown[] = [];
    const saver = {
      putWrites: (_at: unknown, writes: readonly unknown[]) => {
        written.push(...writes);
        return Promise.resolve();
      },
    } as never;
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "scope-1",
      stepEntries,
      lease,
      clock: fake.clock,
      timeout: seconds(15),
      interruption: new AbortController().signal,
      log,
    });
    const leave = stepEntries.visits.enter(makeFrame("scope-1", "late-action"));
    const order: string[] = [];
    const settling = wait.settle().then(() => {
      order.push("settled");
    });

    await new Promise(setImmediate);
    wait.capture({
      graph: {
        nodes: {
          "late-action": {
            writers: [
              {
                invoke: async (_update: unknown, conf?: RunnableConfig) => {
                  order.push("writer");
                  const send = conf?.configurable?.__pregel_send as
                    ((w: readonly (readonly [string, unknown])[]) => void) | undefined;
                  send?.([["compensations", [{ key: "k1" }]]]);
                },
              },
            ],
          },
        },
      },
      saver,
      nodeName: "late-action",
      update: { compensations: [{ key: "k1" }] },
      config: {
        configurable: {
          thread_id: "exec-1",
          checkpoint_ns: "late:1|task",
          checkpoint_id: "cp-1",
          __pregel_task_id: "task-1",
          __pregel_send: () => undefined,
        },
      } as RunnableConfig,
    });
    leave();
    await settling;

    expect(order).toEqual(["writer", "settled"]);
    expect(written).toEqual([["compensations", [{ key: "k1" }]]]);
  });

  it("refuses a late write and logs when the lease is lost right before putWrites", async () => {
    const stepEntries = new StepEntries();
    const fake = makeFakeClock();
    const { log, warnings } = makeLog();
    const leaseCtrl = new AbortController();
    const lease = {
      signal: leaseCtrl.signal,
      scopeKey: "scope-1",
      leaveToExpire: vi.fn(),
    };
    const putWrites = vi.fn(() => Promise.resolve());
    const saver = { putWrites } as never;
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "scope-1",
      stepEntries,
      lease,
      clock: fake.clock,
      timeout: seconds(15),
      interruption: new AbortController().signal,
      log,
    });
    const leave = stepEntries.visits.enter(makeFrame("scope-1", "pay-action"));
    const settling = wait.settle();
    await new Promise(setImmediate);

    wait.capture({
      graph: { nodes: { "pay-action": { writers: [{ invoke: () => Promise.resolve() }] } } },
      saver,
      nodeName: "pay-action",
      update: {},
      config: {
        configurable: {
          thread_id: "exec-1",
          checkpoint_ns: "pay:1|task",
          checkpoint_id: "cp-1",
          __pregel_task_id: "task-1",
          __pregel_send: () => undefined,
        },
      } as RunnableConfig,
    });
    leaseCtrl.abort(new ExecutionCancelledError({ message: "taken" }));
    leave();
    await settling;

    expect(putWrites).not.toHaveBeenCalled();
    expect(wait.hasUnstored).toBe(true);
    expect(warnings.some((w) => w.message.includes("pay-action"))).toBe(true);
  });

  it("retries transient late-write errors while the lease is held and succeeds", async () => {
    const stepEntries = new StepEntries();
    const fake = makeFakeClock();
    const { log } = makeLog();
    const lease = {
      signal: new AbortController().signal,
      scopeKey: "scope-1",
      leaveToExpire: vi.fn(),
    };
    let calls = 0;
    const saver = {
      putWrites: () => {
        calls += 1;
        if (calls === 1) return Promise.reject(new Error("transient sqlite busy"));
        return Promise.resolve();
      },
    } as never;
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "scope-1",
      stepEntries,
      lease,
      clock: fake.clock,
      timeout: seconds(15),
      interruption: new AbortController().signal,
      log,
    });
    wait.capture({
      graph: { nodes: { "pay-action": { writers: [{ invoke: () => Promise.resolve() }] } } },
      saver,
      nodeName: "pay-action",
      update: {},
      config: {
        configurable: {
          thread_id: "exec-1",
          checkpoint_ns: "pay:1|task",
          checkpoint_id: "cp-1",
          __pregel_task_id: "task-1",
          __pregel_send: () => undefined,
        },
      } as RunnableConfig,
    });

    await wait.settle();

    expect(calls).toBe(2);
    expect(wait.hasUnstored).toBe(false);
  });

  it("throws EffectOutcomeUnknownError, records unknown effects, and marks unstored on final refusal (H1)", async () => {
    const stepEntries = new StepEntries();
    const fake = makeFakeClock();
    const { log, warnings } = makeLog();
    const lease = {
      signal: new AbortController().signal,
      scopeKey: "scope-1",
      leaveToExpire: vi.fn(),
    };
    const recorded: unknown[] = [];
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "scope-1",
      stepEntries,
      lease,
      clock: fake.clock,
      timeout: seconds(15),
      interruption: new AbortController().signal,
      log,
      onUnstored: (effects) => {
        recorded.push(...effects);
        return Promise.resolve();
      },
    });
    wait.capture({
      graph: {},
      saver: { putWrites: vi.fn() } as never,
      nodeName: "pay-action",
      update: {},
      config: { configurable: { thread_id: "exec-1" } } as RunnableConfig,
    });

    await expect(wait.settle()).rejects.toThrow("pay-action");
    expect(wait.hasUnstored).toBe(true);
    expect(recorded).toEqual([{ name: "pay-action", executionId: "exec-1" }]);
    expect(warnings.some((w) => w.code === "execution.late-write-failed")).toBe(true);
  });

  it("does not hold or store when late write is refused as erased (H1)", async () => {
    const { ExecutionError } = await import("../../src/core/error-families/run-errors.js");
    const stepEntries = new StepEntries();
    const fake = makeFakeClock();
    const { log, warnings } = makeLog();
    const lease = {
      signal: new AbortController().signal,
      scopeKey: "scope-1",
      leaveToExpire: vi.fn(),
    };
    const onUnstored = vi.fn(() => Promise.resolve());
    const putWrites = vi.fn(() =>
      Promise.reject(
        new ExecutionError.Erased({
          scopeKey: "write",
          tenantId: "acme",
          leaseExecutionId: "exec-1",
          rootExecutionId: "exec-1",
          token: 1,
          effect: "putCheckpointWrites",
        }),
      ),
    );
    const saver = { putWrites } as never;
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "scope-1",
      stepEntries,
      lease,
      clock: fake.clock,
      timeout: seconds(15),
      interruption: new AbortController().signal,
      log,
      onUnstored,
    });
    wait.capture({
      graph: { nodes: { "pay-action": { writers: [{ invoke: () => Promise.resolve() }] } } },
      saver,
      nodeName: "pay-action",
      update: {},
      config: {
        configurable: {
          thread_id: "exec-1",
          tenant_id: "acme",
          checkpoint_ns: "pay:1|task",
          checkpoint_id: "cp-1",
          __pregel_task_id: "task-1",
          __pregel_send: () => undefined,
        },
      } as RunnableConfig,
    });

    await wait.settle();

    expect(putWrites).toHaveBeenCalledTimes(1);
    expect(onUnstored).not.toHaveBeenCalled();
    expect(wait.hasUnstored).toBe(false);
    expect(
      warnings.some(
        (w) => w.code === "execution.late-write-refused" && w.message.includes("erased"),
      ),
    ).toBe(true);
  });

  it("child PassWait inherits parent closing state and propagates unstored flag (M2)", async () => {
    const stepEntries = new StepEntries();
    const fake = makeFakeClock();
    const { log } = makeLog();
    const lease = {
      signal: new AbortController().signal,
      scopeKey: "scope-1",
      leaveToExpire: vi.fn(),
    };
    const parent = new PassWait({
      tree: TREE,
      scopeKey: "scope-1",
      stepEntries,
      lease,
      clock: fake.clock,
      timeout: seconds(15),
      interruption: new AbortController().signal,
      log,
    });
    const childBefore = parent.forChild("child-1");
    expect(childBefore.isClosing).toBe(false);

    await parent.settle();

    const childAfter = parent.forChild("child-1");
    expect(childBefore.isClosing).toBe(true);
    expect(childAfter.isClosing).toBe(true);
    childAfter.capture({
      graph: {},
      saver: { putWrites: vi.fn() } as never,
      nodeName: "child-step",
      update: {},
      config: { configurable: { thread_id: "exec-1/child/child-1" } } as RunnableConfig,
    });
    await expect(childAfter.settle()).rejects.toThrow("child-step");
    expect(parent.hasUnstored).toBe(true);
  });

  it("delegates Immediate pause-fenced late write to retakeAboveFence and falls back to H1 when taken (M4)", async () => {
    const stepEntries = new StepEntries();
    const fake = makeFakeClock();
    const { log, warnings } = makeLog();
    const lease = {
      signal: new AbortController().signal,
      scopeKey: "scope-1",
      leaveToExpire: vi.fn(),
    };
    const retakeAboveFence = vi.fn(() =>
      Promise.resolve({ ok: false as const, reason: "taken-by-other" as const }),
    );
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "scope-1",
      stepEntries,
      lease,
      clock: fake.clock,
      timeout: seconds(15),
      interruption: new AbortController().signal,
      log,
      isPauseFenced: () => Promise.resolve(true),
      retakeAboveFence,
    });
    wait.capture({
      graph: { nodes: { "pay-action": { writers: [{ invoke: () => Promise.resolve() }] } } },
      saver: { putWrites: vi.fn() } as never,
      nodeName: "pay-action",
      update: {},
      config: {
        configurable: {
          thread_id: "exec-1",
          checkpoint_ns: "pay:1|task",
          checkpoint_id: "cp-1",
          __pregel_task_id: "task-1",
          __pregel_send: () => undefined,
        },
      } as RunnableConfig,
    });

    await expect(wait.settle()).rejects.toThrow();
    expect(retakeAboveFence).toHaveBeenCalledTimes(1);
    expect(wait.hasUnstored).toBe(true);
    expect(lease.leaveToExpire).toHaveBeenCalledTimes(1);
    expect(warnings.some((w) => w.message.includes("another instance took the lease"))).toBe(true);
  });

  it("retries a transient error after retaking above the pause fence", async () => {
    const stepEntries = new StepEntries();
    const fake = makeFakeClock();
    const { log } = makeLog();
    const lease = {
      signal: new AbortController().signal,
      scopeKey: "scope-1",
      leaveToExpire: vi.fn(),
    };
    const retakeAboveFence = vi.fn(() => Promise.resolve({ ok: true as const }));
    let calls = 0;
    const putWrites = vi.fn(() => {
      calls += 1;
      if (calls === 1) return Promise.reject(new Error("transient sqlite busy"));
      return Promise.resolve();
    });
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "scope-1",
      stepEntries,
      lease,
      clock: fake.clock,
      timeout: seconds(15),
      interruption: new AbortController().signal,
      log,
      isPauseFenced: () => Promise.resolve(true),
      retakeAboveFence,
    });
    wait.capture({
      graph: { nodes: { "pay-action": { writers: [{ invoke: () => Promise.resolve() }] } } },
      saver: { putWrites } as never,
      nodeName: "pay-action",
      update: {},
      config: {
        configurable: {
          thread_id: "exec-1",
          checkpoint_ns: "pay:1|task",
          checkpoint_id: "cp-1",
          __pregel_task_id: "task-1",
          __pregel_send: () => undefined,
        },
      } as RunnableConfig,
    });

    await wait.settle();

    expect(retakeAboveFence).toHaveBeenCalledTimes(1);
    expect(calls).toBe(2);
    expect(wait.hasUnstored).toBe(false);
  });

  it("marks entry unstored when lease signal aborts during retry sleep", async () => {
    const stepEntries = new StepEntries();
    const leaseCtrl = new AbortController();
    const lease = { signal: leaseCtrl.signal, scopeKey: "scope-1", leaveToExpire: vi.fn() };
    const { log } = makeLog();
    const clock = {
      now: () => new Date(0),
      sleep: (_ms: number, signal?: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              reject(new Error("lease lost during sleep"));
            },
            { once: true },
          );
          queueMicrotask(() => {
            leaseCtrl.abort(new Error("lease lost"));
          });
        }),
      setTimeout: () => 0,
      clearTimeout: () => undefined,
    } as never;
    const putWrites = vi.fn(() => Promise.reject(new Error("transient sqlite busy")));
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "scope-1",
      stepEntries,
      lease,
      clock,
      timeout: seconds(15),
      interruption: new AbortController().signal,
      log,
    });
    wait.capture({
      graph: { nodes: { "pay-action": { writers: [{ invoke: () => Promise.resolve() }] } } },
      saver: { putWrites } as never,
      nodeName: "pay-action",
      update: {},
      config: {
        configurable: {
          thread_id: "exec-1",
          checkpoint_ns: "pay:1|task",
          checkpoint_id: "cp-1",
          __pregel_task_id: "task-1",
          __pregel_send: () => undefined,
        },
      } as RunnableConfig,
    });

    await expect(wait.settle()).rejects.toThrow("lease lost during sleep");
    expect(wait.hasUnstored).toBe(true);
  });

  it("shares one cleanup timeout bound with cleanupsRan instead of waiting twice (#1341b, #1852)", async () => {
    const stepEntries = new StepEntries();
    const { log } = makeLog();
    let now = 1000;
    const sleeps: number[] = [];
    const clock = {
      now: () => new Date(now),
      monotonicNow: () => now,
      sleep: (ms: number) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      setTimeout: () => 0,
      clearTimeout: () => undefined,
    } as never;
    const aborted = new AbortController();
    aborted.abort(new ExecutionCancelledError({ message: "cancelled" }));
    const frame = makeFrame("scope-1", "pay-action");
    const leaveVisit = stepEntries.visits.enter(frame);
    const leaveCleanup = stepEntries.cleanups.enter(frame, { signal: aborted.signal });
    const cleanupBound: SharedCleanupBound = {};
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "scope-1",
      stepEntries,
      lease: { signal: new AbortController().signal, scopeKey: "scope-1", leaveToExpire: vi.fn() },
      clock,
      timeout: seconds(15),
      cleanupBound,
      interruption: new AbortController().signal,
      log,
    });

    const settling = wait.settle();
    now = 4000;
    leaveVisit();
    await settling;
    expect(cleanupBound.startedAt).toBe(1000);

    await cleanupsRan({
      tree: TREE,
      stepEntries,
      timeout: seconds(5),
      clock,
      bound: cleanupBound,
    });
    expect(sleeps).toEqual([seconds(15), seconds(2)]);

    now = 7000;
    await cleanupsRan({
      tree: TREE,
      stepEntries,
      timeout: seconds(5),
      clock,
      bound: cleanupBound,
    });
    expect(sleeps).toEqual([seconds(15), seconds(2)]);
    leaveCleanup();
  });

  it("#openNow returns empty list without throwing if stepEntries disappears after hasOpen", async () => {
    const stepEntries = new StepEntries();
    const leaveVisit = stepEntries.visits.enter(makeFrame("scope-1", "pay-action"));
    const fake = makeFakeClock();
    const { log, warnings } = makeLog();
    const lease = {
      signal: AbortSignal.abort(new Error("lost")),
      scopeKey: "scope-1",
      leaveToExpire: vi.fn(),
    };
    let reads = 0;
    const options = {
      tree: TREE,
      scopeKey: "scope-1",
      get stepEntries(): StepEntries | undefined {
        reads += 1;
        // Reads 1 (hasOpen in #runSettle), 2 (#waitForSteps local), 3 (hasOpen in #waitForSteps) see it;
        // read 4 (#openNow) sees undefined.
        return reads <= 3 ? stepEntries : undefined;
      },
      lease,
      clock: fake.clock,
      timeout: seconds(5),
      interruption: new AbortController().signal,
      log,
    };
    try {
      await new PassWait(options).settle();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toContain("while unknown still ran");
    } finally {
      leaveVisit();
    }
  });

  it("#waitForSteps returns immediately without warning when stepEntries is undefined on entry", async () => {
    const stepEntries = new StepEntries();
    const leaveVisit = stepEntries.visits.enter(makeFrame("scope-1", "pay-action"));
    const fake = makeFakeClock();
    const { log, warnings } = makeLog();
    const lease = {
      signal: AbortSignal.abort(new Error("lost")),
      scopeKey: "scope-1",
      leaveToExpire: vi.fn(),
    };
    let reads = 0;
    const options = {
      tree: TREE,
      scopeKey: "scope-1",
      get stepEntries(): StepEntries | undefined {
        reads += 1;
        // Read 1 (hasOpen in #runSettle) sees open step; read 2 (#waitForSteps local) sees undefined;
        // read 3 (hasOpen in #waitForSteps if guard is mutated away) sees open step again.
        return reads === 2 ? undefined : stepEntries;
      },
      lease,
      clock: fake.clock,
      timeout: seconds(5),
      interruption: new AbortController().signal,
      log,
    };
    try {
      await new PassWait(options).settle();
      expect(warnings).toEqual([]);
    } finally {
      leaveVisit();
    }
  });

  it("#stopIfInterrupted returns false when interruption is not aborted even if a step is open", async () => {
    const stepEntries = new StepEntries();
    const leaveVisit = stepEntries.visits.enter(makeFrame("scope-1", "late-step"));
    const fake = makeFakeClock();
    const { log, warnings } = makeLog();
    const lease = {
      signal: new AbortController().signal,
      scopeKey: "scope-1",
      leaveToExpire: vi.fn(),
    };
    let hasWhereCalls = 0;
    const origHasWhere = stepEntries.visits.hasWhere.bind(stepEntries.visits);
    vi.spyOn(stepEntries.visits, "hasWhere").mockImplementation((tree, match) => {
      hasWhereCalls += 1;
      // Return true for #runSettle (1), #waitForSteps (2), and #stopIfInterrupted (4); false inside awaitPools (3) so it exits without abort.
      if (hasWhereCalls === 3) return false;
      return origHasWhere(tree, match);
    });
    const wait = new PassWait({
      tree: TREE,
      scopeKey: "scope-1",
      stepEntries,
      lease,
      clock: fake.clock,
      timeout: seconds(5),
      interruption: new AbortController().signal,
      log,
    });
    try {
      await wait.settle();
      expect(wait.hasUnstored).toBe(false);
      expect(lease.leaveToExpire).not.toHaveBeenCalled();
      expect(warnings).toEqual([]);
    } finally {
      leaveVisit();
    }
  });
});
