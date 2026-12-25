/**
 * #1341 review follow-up tests (red first):
 * - HIGH 1: winning / normally-completed branch runs no cleanup whatever its frame (code router)
 * - HIGH 2: execution-level reasons win over Dropped in local child workflows, nested launches, and remote children
 * - MEDIUM 3: step.code-timeout is TimedOut
 * - MEDIUM 4: raw caller AbortSignal (options.signal) wins over Dropped as Cancelled
 * - MEDIUM 5: interruptedOf stops waiting immediately when lease.signal aborts
 * - LOW 6: nested frames share ONE shutdownTimeout bound together (not N * shutdownTimeout)
 */
import { describe, expect, it, vi } from "vitest";
import { InterruptReason } from "../../src/app/interrupt-types.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { ExecutionPausedError, ExecutionStoppedError } from "../../src/app/lease-stopped.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { interruptCleanups, interruptReasonOf } from "../../src/flow/context/interrupt-cleanup.js";
import { interruptedOf } from "../../src/flow/context/frame-interrupt.js";
import { currentFrame, runInFrame, type FrameSpec } from "../../src/flow/context/frame.js";
import { contextsOutsideExecution } from "../../src/flow/context/runtime-contexts.js";
import { giveUp } from "../../src/flow/runtime/given-up.js";
import { watchRunningChild } from "../../src/app/remote/child-watch.js";
import { branchNode } from "../../src/flow/runtime/launch/branch-runner.js";
import { LaunchRegistry } from "../../src/flow/runtime/launch/launch-registry.js";
import { QuorumKind } from "../../src/flow/ast.js";
import { branchConfigOf } from "../../src/flow/runtime/launch/branch-view.js";
import { childRunOf } from "../../src/flow/runtime/child-identity.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { stepCoordinatesOf } from "../../src/graph/step-coordinates.js";
import { newRunContext } from "../../src/core/run-context.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";

class DummyWorkflow {
  readonly kind = "workflow";
}
class DummyAction {
  readonly kind = "action";
}
class DummyRouter {
  readonly kind = "router";
}

const frameSpecOf = (
  signal: AbortSignal,
  services: FrameSpec["services"] = {},
  leaseSignal?: AbortSignal,
): FrameSpec => ({
  execution: {
    executionId: "exec-1",
    threadId: "t-1",
    ownerId: undefined,
    signal,
    workflow: {
      type: DummyWorkflow,
      name: "w",
      version: "1.0.0",
      startedVersion: "1.0.0",
      configHash: "h",
    },
    tenant: { tenantId: "acme" } as FrameSpec["execution"]["tenant"],
    values: {},
    ...(leaseSignal === undefined
      ? {}
      : {
          lease: {
            scopeKey: "s-1",
            leaseExecutionId: "exec-1",
            signal: leaseSignal,
            assertHeld: () => undefined,
            enterStep: () => Promise.resolve(() => undefined),
          } as FrameSpec["execution"]["lease"],
        }),
  },
  step: {
    component: {
      type: DummyAction,
      name: "a",
      kind: ComponentKind.Action,
      promptHash: undefined,
      schemaHash: undefined,
    },
    nodeId: "a",
    visitNumber: 1,
    idempotencyKey: "k-1",
    callId: undefined,
    itemIndex: undefined,
    copyNumber: 1,
    toolLoopIteration: undefined,
    validationAttempts: 0,
  },
  services,
});

describe("#1341 review follow-up", () => {
  it("HIGH 1: winning branch that returned normally runs NO onInterrupted cleanup even when runner uses branch-runner's frame directly", async () => {
    const seen: string[] = [];
    const launchKey = "k-win";
    const launchId = "exec-1:k-win:1";
    const branchTicket = {
      index: 0,
      node: "direct-runner",
      nodeId: "direct-runner",
      copyNumber: 1,
      visitNumber: 1,
      stepsBefore: 0,
    };
    const state = {
      runId: "exec-1",
      branch: branchTicket,
      launch: {
        key: launchKey,
        launchId,
        launcher: "start",
        visitNumber: 1,
        maxConcurrency: 2,
        branches: [branchTicket, { ...branchTicket, index: 1, node: "other", nodeId: "other" }],
      },
      scope: {},
      visits: {},
      steps: 0,
      usage: [],
      path: [],
      contexts: { tenant: {}, execution: {} },
      branchRecords: [],
      compensations: [],
      startedVersion: "1.0.0",
      outdatedValues: [],
      piiTokens: {},
      children: [],
    };
    const launch = {
      key: launchKey,
      joinNodeId: "join",
      launch: { items: undefined, arbitratedBy: undefined },
      quorum: { kind: QuorumKind.Count, min: 1, max: 1 },
      groups: [],
    };
    const node = {
      id: "direct-runner",
      kind: ComponentKind.Router,
      component: DummyRouter,
      fields: [],
      declaration: { kind: ComponentKind.Router, options: { name: "direct-runner" } },
    };
    const deps = {
      graph: {
        nodes: new Map([["direct-runner", node]]),
        launches: [launch],
      },
      registry: new LaunchRegistry(),
      workflow: {
        type: DummyWorkflow,
        name: "w",
        version: "1.0.0",
        configHash: "h",
      },
      contexts: contextsOutsideExecution({} as never),
      components: new Map(),
      limits: {
        budgets: {
          exhausted: new AbortController().signal,
          tally: (u: readonly unknown[]) => u,
          check: () => undefined,
          refresh: () => Promise.resolve(),
        },
        maxSteps: 100,
        maxVisits: 10,
      },
      compensation: { interruptTimeout: seconds(5) },
    };
    const directRunner = async () => {
      // Registers directly on branch-runner's frame (no inner action.ts frame)
      currentFrame()?.interrupts.add((reason) => {
        seen.push(`direct:cleanup:${reason}`);
      });
      seen.push("direct:returned");
      return { read: [], value: { value: { ok: true } } };
    };
    const run = branchNode(node as never, directRunner as never, deps as never);
    const config = {
      configurable: {
        run: newRunContext({ runId: "exec-1", signal: new AbortController().signal }),
        clock: new VirtualClock(),
      },
    };
    const out = await run(state as never, config as never);

    expect(seen).toEqual(["direct:returned"]);
    expect(out).toBeDefined();
  });

  it("HIGH 2a/2b: local child workflow and nested launch preserve root executionSignal so cancel/stop/pause win over Dropped", () => {
    const cases: readonly (readonly [string, Error, InterruptReason])[] = [
      ["cancel", new ExecutionCancelledError({ message: "cancel" }), InterruptReason.Cancelled],
      ["stop", new ExecutionStoppedError({ message: "stop" }), InterruptReason.Stopped],
      ["pause", new ExecutionPausedError({ message: "pause" }), InterruptReason.Paused],
      [
        "hand-over",
        new ExecutionLeaseLostError({ rootExecutionId: "r-1" }),
        InterruptReason.HandedOver,
      ],
    ];
    for (const [, rootError, expected] of cases) {
      const rootCtrl = new AbortController();
      const outerLaunch = new AbortController();
      const innerLaunch = new AbortController();

      // Root run context -> outer branch -> inner branch (nested launch) -> local child workflow
      const rootRun = newRunContext({ runId: "root-1", signal: rootCtrl.signal });
      const outerSignal = AbortSignal.any([rootRun.signal, outerLaunch.signal]);
      const outerConfig = branchConfigOf({ configurable: { run: rootRun } }, outerSignal, "root-1");
      const outerRun = outerConfig.configurable?.run as typeof rootRun;
      const innerSignal = AbortSignal.any([outerRun.signal, innerLaunch.signal]);
      const innerConfig = branchConfigOf(outerConfig, innerSignal, "root-1");
      const innerRun = innerConfig.configurable?.run as typeof rootRun;

      const childRun = childRunOf(
        innerConfig,
        frameSpecOf(innerRun.signal) as never,
        {
          executionId: "child-1",
          parentExecutionId: "root-1",
          rootExecutionId: "root-1",
          inheritedUsage: 0,
        },
        {},
        undefined,
      );

      // Both outer & inner giveUp fire FIRST, then root cancel/stop/pause/hand-over fires
      giveUp(outerLaunch);
      giveUp(innerLaunch);
      rootCtrl.abort(rootError);

      // Inner branch and local child workflow must both see the root reason, NOT Dropped
      const nestedOuter = innerRun.executionSignal;
      expect(interruptReasonOf(undefined, innerRun.signal, nestedOuter ? [nestedOuter] : [])).toBe(
        expected,
      );
      const childOuter = childRun.executionSignal;
      expect(interruptReasonOf(undefined, childRun.signal, childOuter ? [childOuter] : [])).toBe(
        expected,
      );
      // Even when visit.ts passes [lease.signal] beside executionSignal
      const leaseCtrl = new AbortController();
      expect(
        interruptReasonOf(
          new ExecutionCancelledError({ message: "from throwIfCancelled" }),
          childRun.signal,
          [...(childOuter ? [childOuter] : []), leaseCtrl.signal],
        ),
      ).toBe(expected);
    }
  });

  it("HIGH 2c: remote child watch keeps treeStop separate so cancel/stop/pause win after giveUp", async () => {
    const stop = new AbortController();
    const treeStop = new AbortController();
    const clock = new VirtualClock();
    const row = {
      tenantId: "acme",
      executionId: "child-1",
      rootExecutionId: "root-1",
    } as never;

    // 1. giveUp arrives first on watchRunningChild
    const watch1 = watchRunningChild(
      {
        clock,
        queue: { findByTenantIdAndExecutionId: () => Promise.resolve({} as never) },
        records: { findByTenantIdAndRunId: () => Promise.resolve(undefined) },
        trees: {
          findByIdInTree: (_t: unknown, key: string) =>
            Promise.resolve(
              key.includes("child-1") ? { reason: "execution-cancelled" } : undefined,
            ),
        } as never,
      },
      row,
      stop,
      undefined,
      treeStop,
    );
    await clock.advance(seconds(11));
    await watch1;
    expect(stop.signal.aborted).toBe(true);
    expect(treeStop.signal.aborted).toBe(false);

    // 2. Concurrent app.stop arrives afterwards on treeStop -> Stopped wins over Dropped
    treeStop.abort(new ExecutionStoppedError({ message: "tree stopped" }));
    const combined = AbortSignal.any([stop.signal, treeStop.signal]);
    expect(interruptReasonOf(undefined, combined, [treeStop.signal])).toBe(InterruptReason.Stopped);
  });

  it("MEDIUM 3: step.code-timeout reports TimedOut (with giveUp and standalone)", () => {
    const codeTimeout = new StepError.CodeTimeout({
      ...stepCoordinatesOf("r", ComponentKind.Router),
      codeName: "r",
      codeKind: "router",
      timeout: seconds(1),
      message: "code timed out",
    });

    const drop = new AbortController();
    giveUp(drop);
    expect(interruptReasonOf(codeTimeout, drop.signal)).toBe(InterruptReason.TimedOut);
    expect(interruptReasonOf(codeTimeout, new AbortController().signal)).toBe(
      InterruptReason.TimedOut,
    );
  });

  it("MEDIUM 4: raw caller AbortSignal (options.signal) wins over Dropped as Cancelled", () => {
    const caller = new AbortController();
    const drop = new AbortController();
    giveUp(drop);
    caller.abort(); // default DOMException("AbortError")

    const combined = AbortSignal.any([caller.signal, drop.signal]);
    expect(interruptReasonOf(undefined, combined, [caller.signal])).toBe(InterruptReason.Cancelled);
  });

  it("New A: when the lease is already lost, cleanups DO run with HandedOver and are awaited under the one bound", async () => {
    const lease = new AbortController();
    const clock = new VirtualClock();
    const sleep = vi.fn((delay: number, signal?: AbortSignal) =>
      clock.sleep(delay as ReturnType<typeof seconds>, signal),
    );
    const seen: string[] = [];
    let releaseCleanup = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });

    const kept = interruptCleanups();
    kept.add(async (reason) => {
      seen.push(`cleanup:start:${reason}`);
      await held;
      seen.push(`cleanup:done:${reason}`);
    });
    lease.abort(new ExecutionLeaseLostError({ rootExecutionId: "r-1" }));

    const interrupted = interruptedOf(
      kept,
      { interruptBound: { timeout: 5000, sleep, now: () => clock.monotonicNow() } },
      lease.signal,
      { outerSignals: [lease.signal], lost: lease.signal },
    );

    let done = false;
    const waiting = interrupted().then(() => {
      done = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toEqual(["cleanup:start:handed-over"]);
    expect(done).toBe(false);

    releaseCleanup();
    await waiting;
    expect(seen).toEqual(["cleanup:start:handed-over", "cleanup:done:handed-over"]);
  });

  it("New B: a typed reason on any outer signal wins over a raw AbortError", () => {
    const rawCaller = new AbortController();
    const lease = new AbortController();
    rawCaller.abort(); // plain DOMException("AbortError")
    lease.abort(new ExecutionLeaseLostError({ rootExecutionId: "r-1" }));

    const combined = AbortSignal.any([rawCaller.signal, lease.signal]);
    expect(interruptReasonOf(undefined, combined, [rawCaller.signal, lease.signal])).toBe(
      InterruptReason.HandedOver,
    );

    const drop = new AbortController();
    giveUp(drop);
    const droppedWithBoth = AbortSignal.any([drop.signal, rawCaller.signal, lease.signal]);
    expect(interruptReasonOf(undefined, droppedWithBoth, [rawCaller.signal, lease.signal])).toBe(
      InterruptReason.HandedOver,
    );
  });

  it("New C: shared CleanupBudget counts time only while a cleanup runs", async () => {
    const drop = new AbortController();
    const clock = new VirtualClock();
    const seen: string[] = [];
    const services = {
      interruptBound: {
        timeout: 5000,
        sleep: (delay: number, signal?: AbortSignal) =>
          clock.sleep(delay as ReturnType<typeof seconds>, signal),
        now: () => clock.monotonicNow(),
      },
    };

    const outer = frameSpecOf(drop.signal, services);
    const inner = frameSpecOf(drop.signal, services);

    await runInFrame(outer, async () => {
      currentFrame()?.interrupts.add((reason) => {
        seen.push(`outer:${reason}`);
      });
      await runInFrame(inner, async () => {
        currentFrame()?.interrupts.add((reason) => {
          seen.push(`inner:${reason}`);
        });
        giveUp(drop);
      });
      // No cleanup is running during this work: must NOT consume the 5 s cleanup budget
      await clock.advance(seconds(6));
    });

    expect(seen).toEqual(["inner:dropped", "outer:dropped"]);
  });

  it("LOW 6: nested frames unwinding together share ONE shutdownTimeout bound", async () => {
    const drop = new AbortController();
    const clock = new VirtualClock();
    const sleepSpy = vi.fn((delay: number, signal?: AbortSignal) =>
      clock.sleep(delay as ReturnType<typeof seconds>, signal),
    );
    const services = {
      interruptBound: { timeout: 5000, sleep: sleepSpy },
    };

    const outer = frameSpecOf(drop.signal, services);
    const inner = frameSpecOf(drop.signal, services);

    const running = runInFrame(outer, async () => {
      // outer frame registers a hanging cleanup
      currentFrame()?.interrupts.add(() => new Promise<void>(() => undefined));
      await runInFrame(inner, async () => {
        currentFrame()?.interrupts.add(() => new Promise<void>(() => undefined));
        giveUp(drop);
      });
    });

    await new Promise((resolve) => setImmediate(resolve));
    // Only ONE timer started across both nested frames!
    await clock.advance(seconds(6));
    await running;

    expect(sleepSpy).toHaveBeenCalledTimes(1);
  });
});
