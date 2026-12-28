/**
 * #1843 (unwind-launch shard) — unit coverage for `cancel-cut.ts`: `isCutByCancel`, `isCancelEnd`,
 * and `withCallersCancel` (pre-aborted caller, hand-over/stop preservation, plain abort wrapping,
 * `{ once: true }` registration, and listener cleanup).
 */
import { describe, expect, it, vi } from "vitest";
import { isCancelEnd, isCutByCancel, withCallersCancel } from "../../src/app/cancel-cut.js";
import { ExecutionStoppedError } from "../../src/app/lease-stopped.js";
import { ApplicationStoppingError, ExecutionCancelledError } from "../../src/core/errors.js";

describe("isCutByCancel and isCancelEnd", () => {
  it("treats only aborted signals whose reason is a non-stop cancel as cut by cancel", () => {
    expect(isCutByCancel(undefined)).toBe(false);

    const live = new AbortController();
    expect(isCutByCancel(live.signal)).toBe(false);

    const cancelled = new AbortController();
    cancelled.abort(new ExecutionCancelledError({ message: "cancelled" }));
    expect(isCutByCancel(cancelled.signal)).toBe(true);

    const stopped = new AbortController();
    stopped.abort(new ExecutionStoppedError({ message: "stopped" }));
    expect(isCutByCancel(stopped.signal)).toBe(false);

    const plain = new AbortController();
    plain.abort(new Error("plain"));
    expect(isCutByCancel(plain.signal)).toBe(false);

    expect(isCancelEnd(new ExecutionCancelledError({ message: "cancelled" }))).toBe(true);
    expect(isCancelEnd(new ExecutionStoppedError({ message: "stopped" }))).toBe(false);
    expect(isCancelEnd(new Error("plain"))).toBe(false);
  });
});

describe("withCallersCancel", () => {
  it("passes the combined stop signals when caller is undefined", async () => {
    const stop = new AbortController();
    const seen = await withCallersCancel(undefined, [stop.signal], async (signal) => {
      expect(signal.aborted).toBe(false);
      stop.abort(new Error("stop"));
      return signal.aborted;
    });
    expect(seen).toBe(true);
  });

  it("handles an already-aborted caller signal and wraps plain errors as ExecutionCancelledError", async () => {
    const caller = new AbortController();
    const cause = new Error("caller aborted");
    caller.abort(cause);
    const stop = new AbortController();

    const reason = await withCallersCancel(caller.signal, [stop.signal], async (signal) => {
      expect(signal.aborted).toBe(true);
      return signal.reason as unknown;
    });
    expect(reason).toBeInstanceOf(ExecutionCancelledError);
    expect((reason as ExecutionCancelledError).message).toBe("the run was cancelled");
    expect((reason as ExecutionCancelledError).cause).toBe(cause);
  });

  it("preserves a hand-over reason from the caller signal", async () => {
    const caller = new AbortController();
    const stopping = new ApplicationStoppingError({ message: "stopping" });
    caller.abort(stopping);
    const stop = new AbortController();

    const reason = await withCallersCancel(
      caller.signal,
      [stop.signal],
      async (signal) => signal.reason as unknown,
    );
    expect(reason).toBe(stopping);
  });

  it("preserves an ExecutionStoppedError reason from the caller signal", async () => {
    const caller = new AbortController();
    const stopped = new ExecutionStoppedError({ message: "stopped" });
    caller.abort(stopped);
    const stop = new AbortController();

    const reason = await withCallersCancel(
      caller.signal,
      [stop.signal],
      async (signal) => signal.reason as unknown,
    );
    expect(reason).toBe(stopped);
  });

  it("registers the abort listener once and removes it when work finishes", async () => {
    const caller = new AbortController();
    const addSpy = vi.spyOn(caller.signal, "addEventListener");
    const removeSpy = vi.spyOn(caller.signal, "removeEventListener");
    const stop = new AbortController();

    await withCallersCancel(caller.signal, [stop.signal], async (signal) => {
      expect(signal.aborted).toBe(false);
    });

    expect(addSpy).toHaveBeenCalledTimes(1);
    const [addType, addListener, addOpts] = addSpy.mock.calls[0] ?? [];
    expect(addType).toBe("abort");
    expect(addOpts).toStrictEqual({ once: true });
    expect(removeSpy).toHaveBeenCalledExactlyOnceWith("abort", addListener);
  });
});
