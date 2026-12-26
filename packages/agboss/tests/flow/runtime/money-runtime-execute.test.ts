/**
 * #1366 (money-runtime shard) — how a run that stopped is read and recorded, each rule on its own: a run stopped by its
 * signal reads as cancelled whatever error the abort surfaced as — unless the instance handed it over (a stop is no
 * failure) —, and a run that failed writes its failed record (after the root's undo, when it has one), except a run
 * handed over, which writes nothing: another instance owns its record.
 */
import { describe, expect, it, vi } from "vitest";
import { ApplicationStoppingError, ExecutionCancelledError } from "../../../src/core/errors.js";
import { CheckpointUnsealError, UnsealReason } from "../../../src/app/sealed-checkpointer.js";
import { RequiredInputMissingError } from "../../../src/flow/runtime/hold-errors.js";
import { drainRun, outcomeError, recordFailure } from "../../../src/run/execute.js";
import { ExecutionPausedError } from "../../../src/app/lease-stopped.js";
import { executionScopeOf } from "../../../src/flow/runtime/carried-scope.js";
import { carrySpend } from "../../../src/flow/runtime/carried-spend.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../../src/finops/usage.js";
import { usd } from "../../../src/units/index.js";

const stopping = () => new ApplicationStoppingError({ message: "stopping" });

describe("#1366: the error a stopped run ends with", () => {
  it("a run whose signal did not fire ends with the error it had, and so does one with no signal", () => {
    const error = new Error("boom");

    expect(outcomeError(error, new AbortController().signal)).toBe(error);
    expect(outcomeError(error, undefined)).toBe(error);
  });

  it("a run whose signal fired ends cancelled, whatever error the abort surfaced as", () => {
    const controller = new AbortController();
    controller.abort();

    const ended = outcomeError(new Error("AbortError"), controller.signal);

    expect(ended).toBeInstanceOf(ExecutionCancelledError);
    expect(ended).toMatchObject({ message: "the run was cancelled" });
  });

  it("a cancel that is already the error stays as it is", () => {
    const controller = new AbortController();
    controller.abort();
    const cancelled = new ExecutionCancelledError({ message: "stopped by the user" });

    expect(outcomeError(cancelled, controller.signal)).toBe(cancelled);
  });

  it("a run handed over (the application is stopping) ends with that, not as cancelled", () => {
    const controller = new AbortController();
    const reason = stopping();
    controller.abort(reason);

    expect(outcomeError(new Error("AbortError"), controller.signal)).toBe(reason);
  });

  it("an error that is a hand-over itself is what the run ends with", () => {
    const handedOver = stopping();

    expect(outcomeError(handedOver, undefined)).toBe(handedOver);
  });

  it("#1700 a run a pause aborted after it failed ends with that failure, never as cancelled or paused", () => {
    const controller = new AbortController();
    const pause = new ExecutionPausedError();
    controller.abort(pause);
    const declined = new Error("declined");

    expect(outcomeError(pause, controller.signal, declined)).toBe(declined);
    expect(outcomeError(pause, controller.signal)).toBe(pause);
  });

  it("#1700 a hand-over still wins over a failure before the pause", () => {
    const controller = new AbortController();
    const reason = stopping();
    controller.abort(reason);

    expect(outcomeError(new Error("AbortError"), controller.signal, new Error("declined"))).toBe(
      reason,
    );
  });
});

describe("#1366: the record of a run that failed", () => {
  it("a failure is written as it is, and is what the run throws", async () => {
    const write = vi.fn(() => Promise.resolve());
    const error = new Error("boom");

    const ended = await recordFailure(error, write);

    expect(ended).toBe(error);
    expect(write).toHaveBeenCalledExactlyOnceWith(error);
  });

  it("a tree's pass undoes the root first: the record gets the end of the undo", async () => {
    const write = vi.fn(() => Promise.resolve());
    const order: string[] = [];
    const undone = new Error("undo failed");
    const unwind = vi.fn((error: unknown) => {
      order.push(`unwind ${(error as Error).message}`);
      return Promise.resolve(undone);
    });
    write.mockImplementation(() => {
      order.push("write");
      return Promise.resolve();
    });

    const ended = await recordFailure(new Error("boom"), write, unwind);

    expect(ended).toBe(undone);
    expect(write).toHaveBeenCalledExactlyOnceWith(undone);
    expect(order).toEqual(["unwind boom", "write"]);
  });

  it("#1694 a fenced holder's unwind that parks it writes no record: the pause it ends with is the end", async () => {
    const write = vi.fn(() => Promise.resolve());
    const parked = new ExecutionPausedError({ message: "parked" });
    const unwind = vi.fn(() => Promise.resolve(parked));
    const cancel = new ExecutionCancelledError({ message: "cancelled" });

    const ended = await recordFailure(cancel, write, unwind);

    expect(ended).toBe(parked);
    expect(unwind).toHaveBeenCalledExactlyOnceWith(cancel);
    expect(write).not.toHaveBeenCalled();
  });

  it("a run handed over writes nothing and undoes nothing: the record stays `running` for the instance that owns it", async () => {
    const write = vi.fn(() => Promise.resolve());
    const unwind = vi.fn(() => Promise.resolve(new Error("x")));
    const handedOver = stopping();

    const ended = await recordFailure(handedOver, write, unwind);

    expect(ended).toBe(handedOver);
    expect(write).not.toHaveBeenCalled();
    expect(unwind).not.toHaveBeenCalled();
  });

  it("a tree the framework holds (#1458) writes nothing and undoes nothing, however the hold's cause is wrapped: the record stays `running` for the drain to park, so a lift continues it", async () => {
    const causes = [
      new RequiredInputMissingError({ node: "n", field: "f", producers: [] }),
      new CheckpointUnsealError({ reason: UnsealReason.KeyLost }),
      new Error("graph", { cause: new CheckpointUnsealError({ reason: UnsealReason.KeyLost }) }),
    ];

    for (const held of causes) {
      const write = vi.fn(() => Promise.resolve());
      const unwind = vi.fn(() => Promise.resolve(new Error("x")));

      const ended = await recordFailure(held, write, unwind);

      expect(ended).toBe(held);
      expect(write).not.toHaveBeenCalled();
      expect(unwind).not.toHaveBeenCalled();
    }
  });

  it("drainRun defaults executionId to empty string when recording carried spend on failure", async () => {
    const error = new Error("boom");
    const carried: UsageRecord = {
      provider: "test-provider",
      ...ZERO_USAGE,
      caller: "agent:a",
      model: "m",
      costUsd: usd(0.5),
      costSource: CostSource.Api,
    };
    carrySpend(error, [carried], executionScopeOf(""));
    const record = vi.fn(() => Promise.resolve());
    const failing = {
      [Symbol.asyncIterator]() {
        return {
          next: () => Promise.reject(error),
        };
      },
    };
    await expect(drainRun(failing, record)).rejects.toBe(error);
    expect(record).toHaveBeenCalledWith([carried]);
  });
});
