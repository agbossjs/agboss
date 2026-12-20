/**
 * #1614 AC3: the root claims of an instance start with its workflows, and stop with it — and start nowhere else: not in the
 * fork of an isolated worker, not for an application with no workflow.
 */
import { describe, expect, it, vi } from "vitest";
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
});
