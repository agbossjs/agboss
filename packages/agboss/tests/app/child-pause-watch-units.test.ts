/**
 * #1341c — the watch of a claimed child over its tree's pause, on a fixed `VirtualClock`: every 10 s the
 * root's lease row is read (the database is the authority, D6). An `Immediate` pause aborts the child at
 * once with a pause (it is parked, never stopped or failed); an `AfterStep` one lets its step finish and
 * starts none (and escalates on the next look when the pause does); no pause, another tree's pause, a
 * pause lifted before the look and a store that does not answer leave the child running.
 */
import { NO_LOSS } from "../../src/testing/contracts/lease-taker.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { describe, expect, it, vi } from "vitest";
import { executionLeasesOf } from "../../src/app/execution-leases.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { ExecutionPausedError, ExecutionStoppedError } from "../../src/app/lease-stopped.js";
import { CANCEL_REQUEST_KEY, InterruptKind } from "../../src/app/interrupt-requests.js";
import { preStartBlockerOf } from "../../src/app/remote/claimed-child-run.js";
import { watchRunningChild } from "../../src/app/remote/child-watch.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import type { QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { VirtualClock } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";

const ROW: QueuedChildExecution = {
  tenantId: "default",
  executionId: "child-1",
  rootExecutionId: "root-1",
  parentExecutionId: "root-1",
  rootWorkflow: "root",
  workflow: "child",
  depth: 2,
  status: ExecutionRecordStatus.Running,
  run: "{}",
  queuedAt: new Date(0),
};

function setup() {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const context = applicationContextOf({
    ...{ name: "pause-watch", version: "1.0.0", instanceId: "instance-1" },
    ...{ startedAt: clock.now(), profiles: ["test"] },
  });
  const repository = new InMemoryExecutionLeaseRepository(storeClockOf(clock), context, database);
  const leases = executionLeasesOf(repository, clock, NO_LOSS);
  const queue = { findByTenantIdAndExecutionId: () => Promise.resolve(ROW) };
  const stop = new AbortController();
  const lease = { stopAfterStep: vi.fn() };
  const trees = new InMemoryExecutionTreeRepository(database);
  const records = { findByTenantIdAndRunId: () => Promise.resolve(undefined) };
  const watching = (override: Partial<Parameters<typeof watchRunningChild>[0]> = {}) =>
    watchRunningChild(
      {
        clock,
        queue,
        trees,
        records,
        leases,
        ...override,
      },
      ROW,
      stop,
      lease,
    );
  return { clock, leases, trees, records, stop, lease, watching, repository };
}

const ROOT = { tenantId: "default", rootExecutionId: "root-1" };

describe("#1341c: a claimed child under its tree's pause", () => {
  it("Immediate: the child is aborted with a pause at the next look, not stopped", async () => {
    const { clock, leases, stop, lease, watching } = setup();
    const watch = watching();
    await clock.advance(seconds(10));
    expect(stop.signal.aborted).toBe(false);

    await leases.requestPause(ROOT, { mode: InterruptMode.Immediate, reason: "freeze" });
    await clock.advance(seconds(10));
    await watch;

    expect(stop.signal.aborted).toBe(true);
    expect(stop.signal.reason).toBeInstanceOf(ExecutionPausedError);
    expect(lease.stopAfterStep).not.toHaveBeenCalled();
  });

  it("#1763 the framework's hold of its tree aborts the child as an Immediate pause does", async () => {
    const { clock, leases, stop, lease, watching } = setup();
    const watch = watching();
    await leases.raiseFrameworkHold(ROOT, {
      reason: HoldReason.CheckpointUnreadable,
      heldByBuildId: "build-1",
    });
    await clock.advance(seconds(10));
    await watch;

    expect(stop.signal.reason).toBeInstanceOf(ExecutionPausedError);
    expect(lease.stopAfterStep).not.toHaveBeenCalled();
  });

  it("#1859 the hold comes on top of an AfterStep pause: the step in flight is aborted, not waited for", async () => {
    const { clock, leases, stop, lease, watching } = setup();
    const watch = watching();
    await leases.requestPause(ROOT, { mode: InterruptMode.AfterStep });
    await leases.raiseFrameworkHold(ROOT, {
      reason: HoldReason.CheckpointUnreadable,
      heldByBuildId: "build-1",
    });
    await clock.advance(seconds(10));
    const isAborted = stop.signal.aborted;
    // an end of the watch without the fix too
    stop.abort();
    await watch;

    expect(isAborted).toBe(true);
    expect(stop.signal.reason).toBeInstanceOf(ExecutionPausedError);
    expect(lease.stopAfterStep).not.toHaveBeenCalled();
  });

  it("AfterStep: its step is not aborted and none starts after it; an escalation to Immediate aborts it", async () => {
    const { clock, leases, stop, lease, watching } = setup();
    const watch = watching();
    await leases.requestPause(ROOT, { mode: InterruptMode.AfterStep });
    await clock.advance(seconds(10));

    expect(lease.stopAfterStep).toHaveBeenCalledOnce();
    expect(lease.stopAfterStep.mock.calls[0]?.[0]).toBeInstanceOf(ExecutionPausedError);
    expect(stop.signal.aborted).toBe(false);

    await leases.requestPause(ROOT, { mode: InterruptMode.Immediate });
    await clock.advance(seconds(10));
    await watch;

    expect(stop.signal.aborted).toBe(true);
    expect(stop.signal.reason).toBeInstanceOf(ExecutionPausedError);
  });

  it("leaves it running: no pause, another tree's pause, a pause lifted before the look, a store that fails", async () => {
    const { clock, leases, stop, lease, watching } = setup();
    const watch = watching();
    await leases.requestPause(
      { tenantId: "default", rootExecutionId: "root-2" },
      { mode: InterruptMode.Immediate },
    );
    await leases.requestPause(ROOT, { mode: InterruptMode.Immediate });
    await leases.unpause(ROOT);
    await clock.advance(seconds(10));
    expect(stop.signal.aborted).toBe(false);

    vi.spyOn(leases, "pauseOf").mockRejectedValue(new Error("down"));
    await leases.requestPause(ROOT, { mode: InterruptMode.Immediate });
    await clock.advance(seconds(10));

    expect(stop.signal.aborted).toBe(false);
    expect(lease.stopAfterStep).not.toHaveBeenCalled();
    stop.abort();
    await watch;
  });
});

describe("stopIfRootEnded: strict pre-start check before a child's first step (P2-8)", () => {
  it("stops immediately on cancel/stop key, mark-only cancel/stop, pause (Immediate/AfterStep), and hold without waiting 10 s", async () => {
    const cases: readonly {
      readonly name: string;
      readonly arrange: (s: ReturnType<typeof setup>) => Promise<void>;
      readonly expected: new (...args: never[]) => Error;
    }[] = [
      {
        name: "cancel key",
        arrange: async (s) => {
          await s.trees.saveIfAbsentInTree(ROOT, CANCEL_REQUEST_KEY, {
            kind: InterruptKind.Cancel,
            requestedAt: "2026-01-01T00:00:00.000Z",
            ownerId: null,
            mode: InterruptMode.Immediate,
          });
        },
        expected: ExecutionCancelledError,
      },
      {
        name: "stop key (AfterStep)",
        arrange: async (s) => {
          await s.trees.saveIfAbsentInTree(ROOT, CANCEL_REQUEST_KEY, {
            kind: InterruptKind.Stop,
            requestedAt: "2026-01-01T00:00:00.000Z",
            ownerId: null,
            mode: InterruptMode.AfterStep,
          });
        },
        expected: ExecutionStoppedError,
      },
      {
        name: "mark-only stop",
        arrange: async (s) => {
          await s.leases.requestStop(ROOT, InterruptMode.Immediate);
        },
        expected: ExecutionStoppedError,
      },
      {
        name: "mark-only cancel",
        arrange: async (s) => {
          await s.leases.requestCancel(ROOT);
        },
        expected: ExecutionCancelledError,
      },
      {
        name: "pause (AfterStep)",
        arrange: async (s) => {
          await s.leases.requestPause(ROOT, { mode: InterruptMode.AfterStep });
        },
        expected: ExecutionPausedError,
      },
      {
        name: "pause (Immediate)",
        arrange: async (s) => {
          await s.leases.requestPause(ROOT, { mode: InterruptMode.Immediate });
        },
        expected: ExecutionPausedError,
      },
      {
        name: "framework hold",
        arrange: async (s) => {
          await s.leases.raiseFrameworkHold(ROOT, {
            reason: HoldReason.CheckpointUnreadable,
            heldByBuildId: "build-1",
          });
        },
        expected: ExecutionPausedError,
      },
    ];

    for (const c of cases) {
      const s = setup();
      await c.arrange(s);
      await expect(
        preStartBlockerOf({ clock: s.clock, trees: s.trees, leases: s.leases }, ROW, s.stop.signal),
      ).resolves.toBeInstanceOf(c.expected);
    }
  });

  it("fails closed on store read errors from findByIdInTree, markedOf, and pauseOf", async () => {
    const failTree = setup();
    vi.spyOn(failTree.trees, "findByIdInTree").mockRejectedValue(new Error("tree down"));
    await expect(
      preStartBlockerOf(
        { clock: failTree.clock, trees: failTree.trees, leases: failTree.leases },
        ROW,
        failTree.stop.signal,
      ),
    ).rejects.toThrow("tree down");

    const failMarked = setup();
    vi.spyOn(failMarked.leases, "markedOf").mockRejectedValue(new Error("markedOf down"));
    await expect(
      preStartBlockerOf(
        { clock: failMarked.clock, trees: failMarked.trees, leases: failMarked.leases },
        ROW,
        failMarked.stop.signal,
      ),
    ).rejects.toThrow("markedOf down");

    const failPause = setup();
    vi.spyOn(failPause.leases, "pauseOf").mockRejectedValue(new Error("pauseOf down"));
    await expect(
      preStartBlockerOf(
        { clock: failPause.clock, trees: failPause.trees, leases: failPause.leases },
        ROW,
        failPause.stop.signal,
      ),
    ).rejects.toThrow("pauseOf down");
  });
});
