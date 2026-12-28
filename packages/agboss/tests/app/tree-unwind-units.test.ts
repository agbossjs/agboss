/** #1341b, #1356 (WP6, unwind shard): a stop's end undoes nothing; any other failure's end is what the root's unwind says. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordToolCost } from "../../src/finops/usage.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { UndoStoppedError } from "../../src/flow/runtime/compensation/stopped-tree.js";
import {
  ExecutionPausedError,
  ExecutionStoppedError,
  isPause,
} from "../../src/app/lease-stopped.js";
import { undoneTreeEnd, unwindingDeps } from "../../src/app/tree-unwind.js";
import { deferredCauseOf } from "../../src/app/deferred-end.js";

const mocks = vi.hoisted(() => ({
  unwoundTree: vi.fn(),
  markDeferredEnd: vi.fn(),
  heldStopStatusOf: vi.fn(),
  keptForNext: vi.fn((_state: unknown, _why: unknown, run: () => Promise<unknown>) => run()),
  toldCallsLeft: vi.fn(() => Promise.resolve()),
  partsOfStopped: vi.fn<() => Promise<readonly unknown[]>>(() => Promise.resolve([])),
  cutOffBy: vi.fn(() => Promise.resolve(undefined)),
  leftUndone: vi.fn(() => Promise.resolve([])),
  assertNothingLeft: vi.fn(() => Promise.resolve()),
}));
const marksStub = (
  d: { readonly compensation?: { readonly trees?: unknown } },
  s: { readonly tenantId: string; readonly runId: string },
) => ({
  trees: d.compensation?.trees,
  tree: { tenantId: s.tenantId, rootExecutionId: s.runId },
  key: "@agboss/unwinding",
});
vi.mock("../../src/app/compensation/root-unwind.js", () => ({
  unwoundTree: mocks.unwoundTree,
  markDeferredEnd: mocks.markDeferredEnd,
  canUnwind: () => true,
  marksOf: marksStub,
}));
vi.mock("../../src/app/held-stop-check.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/app/held-stop-check.js")>();
  return {
    ...actual,
    heldStopStatusOf: (...args: Parameters<typeof actual.heldStopStatusOf>) =>
      mocks.heldStopStatusOf.getMockImplementation() === undefined
        ? actual.heldStopStatusOf(...args)
        : (mocks.heldStopStatusOf(...args) as ReturnType<typeof actual.heldStopStatusOf>),
  };
});
vi.mock("../../src/app/kept-for-next.js", () => ({ keptForNext: mocks.keptForNext }));
vi.mock("../../src/app/compensation/calls-left.js", () => ({
  toldCallsLeft: mocks.toldCallsLeft,
}));
vi.mock("../../src/app/compensation/begun-parts.js", () => ({
  partsOfStopped: mocks.partsOfStopped,
}));
vi.mock("../../src/app/compensation/left-undone.js", () => ({
  cutOffBy: mocks.cutOffBy,
  leftUndone: mocks.leftUndone,
}));
vi.mock("../../src/app/compensation/finish-check.js", () => ({
  assertNothingLeft: mocks.assertNothingLeft,
}));
vi.mock("../../src/app/compensation/tree-unwind-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/compensation/tree-unwind-state.js")>()),
  canUnwind: () => true,
  marksOf: marksStub,
}));

const clearTrees = { findByIdInTree: () => Promise.resolve(undefined) };
const warn = vi.fn();
const log = { warn };
const registry = {
  undosSettled: () => Promise.resolve(new Set<string>()),
  enterRoot: () => () => undefined,
};
const deps = {
  compensation: { trees: clearTrees, registry },
  log,
  config: { name: "w" },
} as never;
const state = { tenantId: "default", runId: "exec-1" } as never;
const signal = new AbortController().signal;
const lease = { tag: "lease" } as never;

beforeEach(() => {
  mocks.unwoundTree.mockReset();
  mocks.markDeferredEnd.mockReset();
  mocks.markDeferredEnd.mockResolvedValue(undefined);
  mocks.heldStopStatusOf.mockReset();
  mocks.keptForNext.mockReset();
  mocks.keptForNext.mockImplementation((_state, _why, run: () => Promise<unknown>) => run());
  mocks.toldCallsLeft.mockClear();
  mocks.partsOfStopped.mockReset();
  mocks.partsOfStopped.mockResolvedValue([]);
  mocks.cutOffBy.mockReset();
  mocks.cutOffBy.mockResolvedValue(undefined);
  mocks.leftUndone.mockReset();
  mocks.leftUndone.mockResolvedValue([]);
  mocks.assertNothingLeft.mockClear();
  warn.mockReset();
});

describe("undoneTreeEnd", () => {
  it("a stop is the end as it is, and the tree's entries stay open: nothing is undone", async () => {
    const stop = new ExecutionStoppedError({ mode: "after-step" } as never);
    const undo: { compensations?: readonly unknown[] } = {};

    const end = await undoneTreeEnd(deps, state, { error: stop, signal, lease }, undo as never);

    expect(end).toBe(stop);
    expect(undo.compensations).toStrictEqual([]);
    expect(mocks.unwoundTree).not.toHaveBeenCalled();
  });

  it("an error caused by a stop is a stop too", async () => {
    const caused = new Error("outer", {
      cause: new ExecutionStoppedError({ mode: "immediate" } as never),
    });

    const end = await undoneTreeEnd(deps, state, { error: caused, signal, lease }, {});

    expect(end).toBe(caused);
    expect(mocks.unwoundTree).not.toHaveBeenCalled();
  });

  it("any other failure is undone by the root's unwind: its records kept, its error the end", async () => {
    const failure = new Error("the pass failed");
    const ended = new Error("an undo failed too");
    mocks.unwoundTree.mockResolvedValue({ compensations: [{ tag: "record" }], error: ended });
    const undo: { compensations?: readonly unknown[] } = {};

    const end = await undoneTreeEnd(deps, state, { error: failure, signal, lease }, undo as never);

    expect(end).toBe(ended);
    expect(undo.compensations).toStrictEqual([{ tag: "record" }]);
    expect(mocks.unwoundTree).toHaveBeenCalledExactlyOnceWith(deps, state, {
      cause: failure,
      signal,
      lease,
    });
  });

  it("refuses to undo and warns when the held-stop store is missing (M1 fail-closed)", async () => {
    const failure = new Error("the pass failed");
    const undo: { compensations?: readonly unknown[] } = {};
    const missingDeps = { compensation: {}, log } as never;

    const end = await undoneTreeEnd(
      missingDeps,
      state,
      { error: failure, signal, lease },
      undo as never,
    );

    expect(end).toBe(failure);
    expect((undo as { isHeldStopMissing?: boolean }).isHeldStopMissing).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      "execution.held-stop-unknown",
      expect.stringContaining("tree store is absent"),
      expect.objectContaining({ executionId: "exec-1" }),
    );
    expect(mocks.unwoundTree).not.toHaveBeenCalled();
  });

  it("refuses to undo and warns when reading the held-stop row throws (M1 fail-closed)", async () => {
    const failure = new Error("the pass failed");
    const undo: { compensations?: readonly unknown[] } = {};
    const failingDeps = {
      compensation: { trees: { findByIdInTree: () => Promise.reject(new Error("store offline")) } },
      log,
    } as never;

    const end = await undoneTreeEnd(
      failingDeps,
      state,
      { error: failure, signal, lease },
      undo as never,
    );

    expect(end).toBe(failure);
    expect((undo as { isHeldStopMissing?: boolean }).isHeldStopMissing).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      "execution.held-stop-unknown",
      expect.stringContaining("store offline"),
      expect.objectContaining({ executionId: "exec-1" }),
    );
    expect(mocks.unwoundTree).not.toHaveBeenCalled();
  });

  it("calls leaveRoot on exit, merges unknownSpend on non-empty values, and skips toldCallsLeft for non-cancel failures", async () => {
    const leaveRoot = vi.fn();
    const enterRoot = vi.fn(() => leaveRoot);
    const spend = recordToolCost("child-action", 0.4);
    const existing = recordToolCost("prev-action", 0.1);
    mocks.unwoundTree.mockResolvedValueOnce({
      compensations: [],
      error: new Error("done"),
      unknownSpend: [spend],
    });
    const undo: { compensations?: readonly unknown[]; unknownSpend?: readonly unknown[] } = {
      unknownSpend: [existing],
    };
    const rootDeps = {
      compensation: { trees: clearTrees, registry: { ...registry, enterRoot } },
      log,
      config: { name: "w" },
    } as never;

    await undoneTreeEnd(
      rootDeps,
      state,
      { error: new Error("boom"), signal, lease },
      undo as never,
    );

    expect(enterRoot).toHaveBeenCalledOnce();
    expect(leaveRoot).toHaveBeenCalledOnce();
    expect(undo.unknownSpend).toStrictEqual([existing, spend]);
    expect(mocks.keptForNext).not.toHaveBeenCalled();
    expect(mocks.toldCallsLeft).not.toHaveBeenCalled();

    const emptySpendUndo: { unknownSpend?: readonly unknown[] } = {};
    mocks.unwoundTree.mockResolvedValueOnce({
      compensations: [],
      error: new Error("done"),
      unknownSpend: [],
    });
    await undoneTreeEnd(
      rootDeps,
      state,
      { error: new Error("boom"), signal, lease },
      emptySpendUndo as never,
    );
    expect(emptySpendUndo.unknownSpend).toBeUndefined();

    const firstSpendUndo: { unknownSpend?: readonly unknown[] } = {};
    mocks.unwoundTree.mockResolvedValueOnce({
      compensations: [],
      error: new Error("done"),
      unknownSpend: [spend],
    });
    await undoneTreeEnd(
      rootDeps,
      state,
      { error: new Error("boom"), signal, lease },
      firstSpendUndo as never,
    );
    expect(firstSpendUndo.unknownSpend).toStrictEqual([spend]);
  });

  it("wraps cancel ends with keptForNext using state+log and 'the end', and calls toldCallsLeft", async () => {
    const cancel = new ExecutionCancelledError({ message: "cancelled" });
    mocks.unwoundTree.mockResolvedValueOnce({ compensations: [], error: cancel });
    const undo = {};

    await undoneTreeEnd(deps, state, { error: cancel, signal, lease }, undo);

    expect(mocks.keptForNext).toHaveBeenCalledExactlyOnceWith(
      { ...(state as object), log },
      "the end",
      expect.any(Function),
    );
    expect(mocks.toldCallsLeft).toHaveBeenCalledOnce();
  });

  it("handles undefined compensation cleanly without throwing on leaveRoot or enterRoot", async () => {
    mocks.heldStopStatusOf.mockImplementationOnce(() => Promise.resolve("clear"));
    mocks.unwoundTree.mockResolvedValueOnce({ compensations: [], error: new Error("ok") });
    const bareDeps = { compensation: undefined, log, config: { name: "w" } } as never;

    await expect(
      undoneTreeEnd(bareDeps, state, { error: new Error("boom"), signal, lease }, {}),
    ).resolves.toMatchObject({ message: "ok" });
  });

  it("leaves non-UndoStoppedError errors propagating and handles UndoStoppedError via stoppedPartsOf", async () => {
    const other = new Error("not-a-stop");
    mocks.unwoundTree.mockRejectedValueOnce(other);
    await expect(
      undoneTreeEnd(deps, state, { error: new Error("boom"), signal, lease }, {}),
    ).rejects.toBe(other);

    const stopped = new UndoStoppedError();
    const stoppedRec = [{ status: "failed" }];
    mocks.unwoundTree.mockRejectedValueOnce(stopped);
    mocks.partsOfStopped.mockResolvedValueOnce(stoppedRec);
    const undo: { compensations?: readonly unknown[] } = {};

    await expect(
      undoneTreeEnd(deps, state, { error: new Error("boom"), signal, lease }, undo as never),
    ).resolves.toBe(stopped);
    expect(undo.compensations).toStrictEqual(stoppedRec);
  });

  it("returns empty compensations for pause errors without calling partsOfStopped", async () => {
    const pause = new ExecutionPausedError({ message: "paused" });
    const undo: { compensations?: readonly unknown[] } = {};

    await expect(
      undoneTreeEnd(deps, state, { error: pause, signal, lease }, undo as never),
    ).resolves.toBe(pause);
    expect(undo.compensations).toStrictEqual([]);
    expect(mocks.partsOfStopped).not.toHaveBeenCalled();

    const stop = new ExecutionStoppedError({ mode: "immediate" } as never);
    const stoppedRec = [{ status: "done" }];
    mocks.partsOfStopped.mockResolvedValueOnce(stoppedRec);
    await expect(
      undoneTreeEnd(deps, state, { error: stop, signal, lease }, undo as never),
    ).resolves.toBe(stop);
    expect(undo.compensations).toStrictEqual(stoppedRec);
    expect(mocks.partsOfStopped).toHaveBeenCalledOnce();
  });

  it("falls back to { reason } when cutOffBy returns undefined for a held stop", async () => {
    const heldDeps = {
      compensation: {
        trees: {
          findByIdInTree: () =>
            Promise.resolve({ reason: "stopped-while-held", requestedAt: "2026-01-01T00:00:00Z" }),
        },
        registry,
      },
      log,
      config: { name: "w" },
    } as never;
    const failure = new Error("failed");
    mocks.cutOffBy.mockResolvedValueOnce(undefined);
    mocks.leftUndone.mockResolvedValueOnce([{ tag: "left" }] as never);
    const undo: { compensations?: readonly unknown[] } = {};

    await expect(
      undoneTreeEnd(heldDeps, state, { error: failure, signal, lease }, undo as never),
    ).resolves.toBe(failure);
    expect(mocks.leftUndone).toHaveBeenCalledExactlyOnceWith(heldDeps, state, {
      reason: "execution-failed",
    });
    expect((undo as { isHeldStopMissing?: boolean }).isHeldStopMissing).toBeUndefined();
    expect(undo.compensations).toStrictEqual([{ tag: "left" }]);
  });
});

describe("unwindingDeps", () => {
  it("is the deps as they are when the application has no compensation parts", () => {
    const bare = { tag: "bare" } as never;

    expect(unwindingDeps(bare, state, { signal, lease, undo: {} })).toBe(bare);
  });

  it("gives the parts a root unwind that ends the tree with the error, and the pass's interruption", async () => {
    const failure = new Error("the pass failed");
    mocks.unwoundTree.mockResolvedValue({ compensations: [], error: failure });
    const interrupted = vi.fn();
    const undo = {};
    const own = {
      compensation: { timeout: 5, trees: clearTrees, registry },
      log,
      other: 1,
    } as never;

    const wrapped: Record<string, unknown> = {
      ...unwindingDeps(own, state, { signal, lease, undo, interrupted }),
    };
    const compensation = wrapped.compensation as {
      timeout: number;
      interrupted: unknown;
      rootUnwind: (e: unknown) => Promise<unknown>;
    };

    expect(wrapped.other).toBe(1);
    expect(compensation.timeout).toBe(5);
    expect(compensation.interrupted).toBe(interrupted);
    expect(await compensation.rootUnwind(failure)).toBe(failure);
    expect(mocks.unwoundTree).toHaveBeenCalledWith(own, state, { cause: failure, signal, lease });
    const nothingLeft = (
      wrapped.compensation as { nothingLeft: (k: readonly unknown[]) => Promise<void> }
    ).nothingLeft;
    await nothingLeft([{ key: "kept-1" }]);
    expect(mocks.assertNothingLeft).toHaveBeenCalledExactlyOnceWith(own, state, {
      signal,
      lease,
      undo,
      interrupted,
      kept: [{ key: "kept-1" }],
    });
  });
});

describe("#1694: the root unwind of a holder a pause or a hold fenced", () => {
  const own = {
    compensation: { timeout: 5, trees: clearTrees, registry },
    log,
    config: { name: "w" },
  } as never;
  const rootUnwindOf = (isFenced?: () => Promise<boolean>) => {
    const fenced = isFenced === undefined ? {} : { isFenced };
    const at = { signal, lease, undo: {}, ...fenced };
    const unwind = unwindingDeps(own, { threadId: "thread-1" } as never, at).compensation
      ?.rootUnwind;
    if (unwind === undefined) throw new Error("no root unwind");
    return unwind;
  };

  it("#1694 undoes nothing under the fenced token: it marks the undo under way, then ends with the pause its rest defers to", async () => {
    const failure = new Error("declined");
    const order: string[] = [];
    mocks.markDeferredEnd.mockImplementation(() => {
      order.push("marked");
      return Promise.resolve();
    });

    const end = await rootUnwindOf(() => {
      order.push("asked");
      return Promise.resolve(true);
    })(failure);

    expect(end).toBeInstanceOf(ExecutionPausedError);
    expect(isPause(end)).toBe(true);
    expect(end).toMatchObject({ message: 'thread "thread-1" was paused', cause: failure });
    expect(deferredCauseOf(end)).toBe(failure);
    expect(order).toEqual(["asked", "marked"]);
    expect(mocks.markDeferredEnd).toHaveBeenCalledExactlyOnceWith(
      own,
      { threadId: "thread-1" },
      failure,
    );
    expect(mocks.unwoundTree).not.toHaveBeenCalled();
  });

  it("#1694 a mark that cannot be written fails the unwind: nothing is deferred without its durable trace", async () => {
    const down = new Error("store down");
    mocks.markDeferredEnd.mockRejectedValue(down);

    await expect(rootUnwindOf(() => Promise.resolve(true))(new Error("declined"))).rejects.toBe(
      down,
    );
    expect(mocks.unwoundTree).not.toHaveBeenCalled();
  });

  it("#1694 a holder above the fence, or one never asked, undoes as before; a stop is not asked at all", async () => {
    const failure = new Error("the pass failed");
    mocks.unwoundTree.mockResolvedValue({ compensations: [], error: failure });

    expect(await rootUnwindOf(() => Promise.resolve(false))(failure)).toBe(failure);
    expect(await rootUnwindOf()(failure)).toBe(failure);
    expect(mocks.unwoundTree).toHaveBeenCalledTimes(2);

    const isFenced = vi.fn(() => Promise.resolve(true));
    const stop = new ExecutionStoppedError({ mode: "immediate" } as never);
    expect(await rootUnwindOf(isFenced)(stop)).toBe(stop);
    expect(isFenced).not.toHaveBeenCalled();
    expect(mocks.markDeferredEnd).not.toHaveBeenCalled();
  });
});
