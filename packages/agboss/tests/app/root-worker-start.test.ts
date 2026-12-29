/**
 * #1614 AC3: the root claims of an instance start with its workflows, and stop with it — and start nowhere else: not in the
 * fork of an isolated worker, not for an application with no workflow.
 */
import { describe, expect, it, vi } from "vitest";
import * as executionLeasesModule from "../../src/app/execution-leases.js";
import * as childEligibilityModule from "../../src/app/remote/child-eligibility.js";
import * as rootWorkersModule from "../../src/app/remote/root-workers.js";
import * as abortedRowsModule from "../../src/application/aborted-rows.js";
import { runsIsolatedChildren } from "../../src/application/isolated-supervisor-of.js";
import { rootWorkersOf } from "../../src/application/root-worker-start.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";

function parts(over: { isolated?: unknown } = {}) {
  const clock = new VirtualClock();
  const queue = {
    claimNextQueued: vi.fn(() => Promise.resolve(undefined)),
    findRunningByStatus: vi.fn(() => Promise.resolve({ items: [] })),
  };
  const worker = {
    infrastructure: {
      rootQueue: queue,
      childQueue: { countByStatus: () => Promise.resolve({ queued: 0 }) },
      records: { findByTenantIdAndRunId: () => Promise.resolve(undefined) },
      clock,
    },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...(over.isolated === undefined ? {} : { isolated: over.isolated }),
  };
  return { clock, queue, worker };
}

const workflow = { deps: { config: { name: "wf" } }, runQueued: vi.fn() };

describe("#1614 AC3: where the root claims start", () => {
  it("AC3: an application with a workflow claims at once, and stops claiming when stopped", async () => {
    const made = parts();
    const workers = rootWorkersOf(
      [workflow as never],
      made.worker as never,
      new AbortController().signal,
    );

    await vi.waitFor(
      () => {
        expect(made.queue.claimNextQueued).toHaveBeenCalled();
      },
      { timeout: 8000 },
    );
    const stopping = workers.stop();
    expect(stopping).toBeInstanceOf(Promise);
    await stopping;
    const asked = made.queue.claimNextQueued.mock.calls.length;
    await made.clock.advance(seconds(61));

    expect(made.queue.claimNextQueued).toHaveBeenCalledTimes(asked);
  });

  it("AC3: the fork of an isolated worker claims no root: its stop is a promise that answers, nothing was read", async () => {
    const made = parts({ isolated: { child: { executionId: "child-1" } } });

    const workers = rootWorkersOf(
      [workflow as never],
      made.worker as never,
      new AbortController().signal,
    );
    const stopping = workers.stop();

    expect(stopping).toBeInstanceOf(Promise);
    await expect(stopping).resolves.toBeUndefined();
    await made.clock.advance(seconds(61));
    expect(made.queue.claimNextQueued).not.toHaveBeenCalled();
  });

  it("AC3: an application with no workflow claims no root", async () => {
    const made = parts();

    const workers = rootWorkersOf([], made.worker as never, new AbortController().signal);

    await expect(workers.stop()).resolves.toBeUndefined();
    await made.clock.advance(seconds(61));
    expect(made.queue.claimNextQueued).not.toHaveBeenCalled();
  });

  it("AC3: an isolated worker without a child (the fork's parent side) claims like any instance", async () => {
    const made = parts({ isolated: {} });

    const workers = rootWorkersOf(
      [workflow as never],
      made.worker as never,
      new AbortController().signal,
    );

    await vi.waitFor(() => {
      expect(made.queue.claimNextQueued).toHaveBeenCalled();
    });
    await workers.stop();
  });

  it("#1609: the workers are told which children the instance runs, and claim with the build's filter of a child", async () => {
    const made = parts();
    const stop = vi.fn(() => Promise.resolve());
    const eligibility = () => Promise.resolve(undefined);
    const ofChildren = vi
      .spyOn(childEligibilityModule, "eligibilityOf")
      .mockReturnValue(eligibility as never);
    const startSpy = vi.spyOn(rootWorkersModule, "startRootWorkers").mockReturnValue({ stop });
    try {
      const signal = new AbortController().signal;
      const workers = rootWorkersOf([workflow as never], made.worker as never, signal, undefined, {
        runsChildren: false,
        runsIsolated: true,
      });
      await vi.waitFor(() => {
        expect(startSpy).toHaveBeenCalledTimes(1);
      });
      expect(startSpy.mock.calls[0]?.[0]).toMatchObject({
        runsChildren: false,
        runsIsolated: true,
        childEligibility: eligibility,
      });
      await workers.stop();
    } finally {
      ofChildren.mockRestore();
      startSpy.mockRestore();
    }
  });

  it.each([
    [{ isolatedWorker: { entry: "x.js" } }, {}, true],
    [{}, { isolated: { isVirtual: true } }, true],
    [{}, { isolated: {} }, false],
    [{ isolatedWorker: {} }, {}, false],
    [{}, {}, false],
  ])("#1609: an instance of %j with %j runs isolated children: %s", (assembled, worker, runs) => {
    expect(runsIsolatedChildren(assembled as never, worker as never)).toBe(runs);
  });

  it("wires leases.onLost to a resolved promise and releaseAborted to releasedOfAborted", async () => {
    const made = parts();
    const stop = vi.fn(() => Promise.resolve());
    let captured: Parameters<typeof rootWorkersModule.startRootWorkers>[0] | undefined;
    let capturedOnLost:
      Parameters<typeof executionLeasesModule.executionLeasesOf>[2]["onLost"] | undefined;
    const leasesSpy = vi
      .spyOn(executionLeasesModule, "executionLeasesOf")
      .mockImplementation((_repo, _clock, options) => {
        capturedOnLost = options.onLost;
        return {} as ReturnType<typeof executionLeasesModule.executionLeasesOf>;
      });
    const startSpy = vi.spyOn(rootWorkersModule, "startRootWorkers").mockImplementation((args) => {
      captured = args;
      return { stop };
    });
    const releasedSpy = vi.spyOn(abortedRowsModule, "releasedOfAborted").mockResolvedValue(7);
    try {
      const workers = rootWorkersOf(
        [workflow as never],
        made.worker as never,
        new AbortController().signal,
      );
      await vi.waitFor(() => {
        expect(captured).toBeDefined();
      });
      if (capturedOnLost === undefined) throw new Error("expected onLost");
      const lostResult = capturedOnLost({ tenantId: "default", rootExecutionId: "r-1" }, false);
      expect(lostResult).toBeInstanceOf(Promise);
      await expect(lostResult).resolves.toBeUndefined();
      expect(captured?.releaseAborted).toBeDefined();
      await expect(captured?.releaseAborted?.()).resolves.toBe(7);
      expect(releasedSpy).toHaveBeenCalledExactlyOnceWith(made.worker.infrastructure);
      await workers.stop();
      expect(stop).toHaveBeenCalledTimes(1);
    } finally {
      leasesSpy.mockRestore();
      startSpy.mockRestore();
      releasedSpy.mockRestore();
    }
  });
});
