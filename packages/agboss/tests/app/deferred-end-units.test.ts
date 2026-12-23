/**
 * #1694 (Option B) — the end a fenced holder defers, on its own: the pause and the output that carry
 * it, and its end at rest — on a lease taken anew above the fence, never while the framework holds
 * the tree or its checkpoint cannot be read.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  deferredCauseOf,
  deferredEndOf,
  deferredOutput,
  deferredPause,
  isDeferredOutput,
} from "../../src/app/deferred-end.js";
import { endedDeferredAtRest } from "../../src/app/deferred-rest.js";
import { observeLeg } from "../../src/app/run-events.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { LeaseTakeoverReason } from "../../src/infrastructure/execution-audit-log.repository.js";

const mocks = vi.hoisted(() => ({ end: vi.fn(), isUnreadable: vi.fn() }));
vi.mock("../../src/app/ended-tree.js", () => ({ endedWithoutPass: mocks.end }));
vi.mock("../../src/app/checkpoint-readable.js", () => ({
  isCheckpointUnreadable: mocks.isUnreadable,
}));

beforeEach(() => {
  mocks.end.mockReset();
  mocks.isUnreadable.mockReset();
  mocks.isUnreadable.mockResolvedValue(false);
});

const STATE = { runId: "root-1", threadId: "thread-1", tenantId: "acme", startedVersion: "1" };
const TREE = { tenantId: "acme", rootExecutionId: "root-1" };

describe("#1694: what carries a deferred end", () => {
  it("#1694 a pause kept for a cause names it, through the errors that wrap it; any other pause names none", () => {
    const failure = new Error("declined");
    const pause = deferredPause(new Error("paused"), failure);
    const wrapped = new Error("outer", { cause: pause });

    expect(deferredPause(pause, failure)).toBe(pause);
    expect(deferredCauseOf(pause)).toBe(failure);
    expect(deferredCauseOf(wrapped)).toBe(failure);
    expect(deferredCauseOf(new Error("paused"))).toBeUndefined();
    expect(deferredCauseOf("not an error")).toBeUndefined();
  });

  it("#1694 an output kept for a cause is not announced and names it; any other output is", () => {
    const failure = new Error("declined");
    const output = { status: ExecutionStatus.Paused };
    const other = { status: ExecutionStatus.Paused };

    expect(deferredOutput(output, failure)).toBe(output);
    expect(isDeferredOutput(output)).toBe(true);
    expect(deferredEndOf(output)).toBe(failure);
    expect(isDeferredOutput(other)).toBe(false);
    expect(deferredEndOf(other)).toBeUndefined();
  });

  it("#1694 a leg's result its predicate does not announce reaches no observer; one it does, does", async () => {
    const onExecutionPause = vi.fn(() => Promise.resolve());
    const observer = { onExecutionPause } as never;
    const result = {
      status: ExecutionStatus.Paused,
      pending: [],
      isExternallyPaused: true,
    } as never;

    expect(
      await observeLeg(
        observer,
        {} as never,
        () => Promise.resolve(result),
        undefined,
        undefined,
        undefined,
        () => false,
      ),
    ).toBe(result);
    expect(onExecutionPause).not.toHaveBeenCalled();
    await observeLeg(observer, {} as never, () => Promise.resolve(result));
    expect(onExecutionPause).toHaveBeenCalledOnce();
  });
});

/** The parts the end at rest reads: the lease store's marks and its hold, the pause checkpointer. */
function partsOf(marks: Promise<unknown>) {
  const order: string[] = [];
  const fresh = {
    signal: new AbortController().signal,
    release: vi.fn(() => {
      order.push("fresh released");
      return Promise.resolve();
    }),
  };
  const leases = {
    pauseOf: vi.fn(() => marks),
    hold: vi.fn((_tree: unknown, _signal: unknown, _take: unknown) => {
      order.push("taken anew");
      return Promise.resolve(fresh);
    }),
  };
  const parts = { deps: { pause: undefined }, leases } as never;
  const own = {
    release: vi.fn(() => {
      order.push("own released");
      return Promise.resolve();
    }),
  };
  const undo = { compensations: [] };
  const held = { lease: own, undo } as never;
  return { parts, leases, fresh, own, held, undo, order };
}

describe("#1694: a deferred end at rest", () => {
  it("#1694 is ended on a lease taken anew after the holder's own goes: with its cause and the pass's undo; its error rejects", async () => {
    const s = partsOf(Promise.resolve({}));
    const failure = new Error("declined");
    const ended = new Error("ended with the undo");
    mocks.end.mockImplementation(() => {
      s.order.push("ended");
      return Promise.resolve({ error: ended, isEnded: true });
    });

    await expect(endedDeferredAtRest(s.parts, STATE, s.held, failure)).rejects.toBe(ended);

    expect(s.order).toEqual(["own released", "taken anew", "ended", "fresh released"]);
    expect(s.leases.pauseOf).toHaveBeenCalledWith(TREE);
    const [tree, signal, take] = s.leases.hold.mock.calls[0] ?? [];
    expect(tree).toStrictEqual(TREE);
    expect(signal).toBeUndefined();
    expect(take).toStrictEqual({ reason: LeaseTakeoverReason.Unwinding, isTakeover: false });
    const [, state, end] = mocks.end.mock.calls[0] as [unknown, unknown, Record<string, unknown>];
    expect(state).toBe(STATE);
    expect(end).toMatchObject({ cause: failure, lease: s.fresh, signal: s.fresh.signal });
    expect(end.undo).toBe(s.undo);
  });

  it("#1694 a cancel's end is its output; a cause that is no error is made one", async () => {
    const s = partsOf(Promise.resolve({}));
    const output = { status: ExecutionStatus.Cancelled };
    mocks.end.mockResolvedValue({ error: new Error("cancelled"), isEnded: true, output });

    expect(await endedDeferredAtRest(s.parts, STATE, s.held, "thrown text")).toBe(output);
    const [, , end] = mocks.end.mock.calls[0] as [unknown, unknown, { cause: Error }];
    expect(end.cause).toBeInstanceOf(Error);
    expect(end.cause.message).toBe("thrown text");
    expect(s.fresh.release).toHaveBeenCalledOnce();
  });

  it("#1694 a tree the framework holds, whose checkpoint cannot be read, or whose marks cannot be read, is not ended: it parks", async () => {
    for (const s of [
      partsOf(Promise.resolve({ hold: { reason: "x" } })),
      partsOf(Promise.reject(new Error("store down"))),
    ]) {
      expect(await endedDeferredAtRest(s.parts, STATE, s.held, new Error("x"))).toBeUndefined();
      expect(s.order).toEqual([]);
    }
    mocks.isUnreadable.mockResolvedValue(true);
    const unreadable = partsOf(Promise.resolve({}));
    expect(
      await endedDeferredAtRest(unreadable.parts, STATE, unreadable.held, new Error("x")),
    ).toBeUndefined();
    expect(unreadable.order).toEqual([]);
    expect(mocks.isUnreadable).toHaveBeenCalledWith({ pause: undefined }, STATE);
    expect(mocks.end).not.toHaveBeenCalled();
  });
});
