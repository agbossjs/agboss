import { beforeEach, describe, expect, it, vi } from "vitest";
import { pauseThread } from "../../src/app/pause-thread.js";
import { unpauseThread } from "../../src/app/unpause-thread.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { leftByChange } from "../../src/core/made-change.js";

const mocks = vi.hoisted(() => ({
  pausedQueued: vi.fn(),
  unpausedQueued: vi.fn(),
  requeuedUnbegun: vi.fn(),
  checked: vi.fn(),
  reportedResultOf: vi.fn((x: unknown) => x),
}));

vi.mock("../../src/app/pause-queued.js", () => ({
  pausedQueued: mocks.pausedQueued,
  unpausedQueued: mocks.unpausedQueued,
}));
vi.mock("../../src/app/unpause-unbegun.js", () => ({
  requeuedUnbegun: mocks.requeuedUnbegun,
}));
vi.mock("../../src/app/request-checks.js", () => ({
  requestChecksOf: () => ({ checked: mocks.checked }),
}));
vi.mock("../../src/app/result.js", () => ({
  reportedResultOf: mocks.reportedResultOf,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pausedQueued.mockResolvedValue({ state: "not-running", executionIds: new Set() });
  mocks.unpausedQueued.mockResolvedValue({ executionIds: new Set(), output: undefined });
  mocks.requeuedUnbegun.mockResolvedValue(undefined);
  mocks.checked.mockResolvedValue(undefined);
});

const baseParts = (overrides: Record<string, unknown> = {}) =>
  ({
    admit: (_ctx: unknown, fn: () => Promise<unknown>) => fn(),
    known: () => Promise.resolve(),
    deps: {
      config: { name: "w", version: "1" },
      turns: {
        findOpenRootsByThread: vi.fn(() => Promise.resolve([])),
        lastTurns: vi.fn(() => Promise.resolve([])),
        threadOwner: vi.fn(() => Promise.resolve(undefined)),
      },
    },
    live: {
      treesOf: vi.fn(() => []),
    },
    leases: {
      markedOf: vi.fn(() => Promise.resolve({ isCancelRequested: false, stop: undefined })),
      requestPause: vi.fn(() => Promise.resolve()),
      pauseOf: vi.fn(() => Promise.resolve({})),
    },
    moves: {
      unpaused: vi.fn(() => Promise.resolve({ status: "finished" })),
    },
    ...overrides,
  }) as never;

describe("pauseThread", () => {
  it("names PauseExecutionOptions when mode is invalid", async () => {
    await expect(
      pauseThread(baseParts(), "t-1", { tenantId: "acme", mode: "bogus" as never }),
    ).rejects.toThrow(/PauseExecutionOptions/);
  });

  it("checks live trees and wraps later steps with withinChange only after marking one", async () => {
    const boom = new Error("queue failed");
    mocks.pausedQueued.mockRejectedValueOnce(boom);
    const emptyParts = baseParts();
    await expect(pauseThread(emptyParts, "t-1", { tenantId: "acme" })).rejects.toBe(boom);
    expect(leftByChange(boom)).toBe(false);
    expect(mocks.checked).not.toHaveBeenCalled();

    const boom2 = new Error("queue failed after mark");
    mocks.pausedQueued.mockRejectedValueOnce(boom2);
    const markedParts = baseParts({
      live: { treesOf: () => [{ tenantId: "acme", rootExecutionId: "r-1" }] },
    });
    await expect(pauseThread(markedParts, "t-1", { tenantId: "acme" })).rejects.toBe(boom2);
    expect(leftByChange(boom2)).toBe(true);
    expect(mocks.checked).toHaveBeenCalledOnce();
  });
});

/** Parts whose workflow has `roots` open on the thread. */
const withRoots = (
  roots: readonly { readonly runId: string; readonly status: string }[],
  overrides: Record<string, unknown> = {},
) =>
  baseParts({
    deps: {
      config: { name: "w", version: "1" },
      turns: {
        findOpenRootsByThread: () =>
          Promise.resolve(roots.map((root) => ({ ...root, workflow: "w" }))),
      },
    },
    ...overrides,
  });

describe("#1609: a root the queue answered for is not handled again as a stored one", () => {
  it("a pause leaves it to the queue, whatever its record says by then", async () => {
    mocks.pausedQueued.mockResolvedValueOnce({
      state: "paused",
      executionIds: new Set(["q-1"]),
    });
    const requestPause = vi.fn(() => Promise.resolve());
    const leases = {
      markedOf: () => Promise.resolve({ isCancelRequested: false, stop: undefined }),
      requestPause,
    };
    const parts = withRoots([{ runId: "q-1", status: "running" }], { leases });

    expect(await pauseThread(parts, "t-1", { tenantId: "acme" })).toEqual({ state: "paused" });
    expect(requestPause).not.toHaveBeenCalled();
  });

  it("an unpause moves the newest root that began and the queue did not take back", async () => {
    mocks.unpausedQueued.mockResolvedValueOnce({
      executionIds: new Set(["q-1"]),
      output: undefined,
    });
    const pauseOf = vi.fn((_tree: unknown) => Promise.resolve({ pause: { mode: "after-step" } }));
    const requeued = { status: "requeued" };
    mocks.requeuedUnbegun.mockResolvedValueOnce(requeued);
    const roots = [
      { runId: "r-0", status: "paused" },
      { runId: "r-1", status: "paused" },
      { runId: "q-1", status: "running" },
      { runId: "q-2", status: "queued" },
    ];

    const output = await unpauseThread(withRoots(roots, { leases: { pauseOf } }), "t-1", {
      tenantId: "acme",
    });

    expect(output).toBe(requeued);
    expect(pauseOf.mock.calls).toEqual([[{ tenantId: "acme", rootExecutionId: "r-1" }]]);
  });
});

describe("unpauseThread", () => {
  it("returns queued.output when no begun root exists, and throws NotPaused when an open queued root exists", async () => {
    const queuedOut = { status: "queued" };
    mocks.unpausedQueued.mockResolvedValueOnce({
      executionIds: new Set(["q-1"]),
      output: queuedOut,
    });
    expect(await unpauseThread(baseParts(), "t-1", { tenantId: "acme" })).toBe(queuedOut);

    // open root in queued set -> NotPaused (not AlreadyTerminal)
    mocks.unpausedQueued.mockResolvedValueOnce({
      executionIds: new Set(["q-1"]),
      output: undefined,
    });
    const withOpen = baseParts({
      deps: {
        config: { name: "w", version: "1" },
        turns: {
          findOpenRootsByThread: () =>
            Promise.resolve([{ runId: "q-1", workflow: "w", status: "running" }]),
        },
      },
    });
    await expect(unpauseThread(withOpen, "t-1", { tenantId: "acme" })).rejects.toBeInstanceOf(
      PauseError.NotPaused,
    );

    // only terminal roots -> AlreadyTerminal
    const allDone = baseParts({
      deps: {
        config: { name: "w", version: "1" },
        turns: {
          findOpenRootsByThread: () => Promise.resolve([]),
          lastTurns: () =>
            Promise.resolve([{ runId: "done-1", workflow: "w", status: "answered" }]),
        },
      },
    });
    await expect(unpauseThread(allDone, "t-1", { tenantId: "acme" })).rejects.toBeInstanceOf(
      ExecutionError.AlreadyTerminal,
    );
  });

  it("returns queued.output when a begun root is not paused, and returns requeuedUnbegun without calling moves.unpaused", async () => {
    const queuedOut = { status: "queued" };
    mocks.unpausedQueued.mockResolvedValueOnce({
      executionIds: new Set(),
      output: queuedOut,
    });
    const unfrozen = baseParts({
      deps: {
        config: { name: "w", version: "1" },
        turns: {
          findOpenRootsByThread: () =>
            Promise.resolve([{ runId: "r-1", workflow: "w", status: "paused" }]),
        },
      },
      leases: { pauseOf: () => Promise.resolve({}) },
    });
    expect(await unpauseThread(unfrozen, "t-1", { tenantId: "acme" })).toBe(queuedOut);

    const requeued = { status: "requeued" };
    mocks.requeuedUnbegun.mockResolvedValueOnce(requeued);
    const unpausedMove = vi.fn();
    const frozen = baseParts({
      deps: {
        config: { name: "w", version: "1" },
        turns: {
          findOpenRootsByThread: () =>
            Promise.resolve([{ runId: "r-1", workflow: "w", status: "paused" }]),
        },
      },
      leases: { pauseOf: () => Promise.resolve({ pause: { mode: "after-step" } }) },
      moves: { unpaused: unpausedMove },
    });
    expect(await unpauseThread(frozen, "t-1", { tenantId: "acme" })).toBe(requeued);
    expect(unpausedMove).not.toHaveBeenCalled();
  });
});
