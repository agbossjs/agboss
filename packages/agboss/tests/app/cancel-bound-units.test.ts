/**
 * #1850 (cancel shard) — how long one `app.cancel` waits for the ends it carries out itself: `compensationTimeout` for all of
 * them, after which they go on by themselves, in flight for the instance's stop, and a failure of one is told in the log.
 */
import { describe, expect, it, vi } from "vitest";
import { CancelBound } from "../../src/app/cancel-bound.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { CallOutcomeUnknownError } from "../../src/flow/runtime/hold-errors.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds, type Milliseconds } from "../../src/units/index.js";

const TREE = { tenantId: "acme", rootExecutionId: "run-1" };

/** An end the test settles. */
function endOf<T>() {
  let done = (_value: T): void => undefined;
  let failed = (_error: Error): void => undefined;
  const ending = new Promise<T>((resolve, reject) => {
    done = resolve;
    failed = reject;
  });
  return { end: () => ending, done, failed };
}

function boundOf(timeout?: Milliseconds) {
  const clock = new VirtualClock();
  const warn = vi.fn();
  const moving = vi.fn(<T>(move: Promise<T>): Promise<T> => move);
  const compensation = timeout === undefined ? undefined : { timeout, log: { warn } };
  const bound = new CancelBound({ clock, live: { moving }, deps: { compensation } } as never);
  return { bound, clock, warn, moving };
}

/** What `work` came to so far. */
function seen(work: Promise<unknown>): unknown[] {
  const answers: unknown[] = [];
  work.then(
    (value) => answers.push(value),
    (error: unknown) => answers.push(error),
  );
  return answers;
}

describe("#1850: the bound of a cancel", () => {
  it("an end in time is the answer, in flight for the stop, and nothing is pending", async () => {
    const { bound, moving } = boundOf(seconds(30));

    expect(await bound.within(TREE, () => Promise.resolve("ended"), "late")).toBe("ended");
    expect(bound.isPending).toBe(false);
    expect(moving).toHaveBeenCalledTimes(1);
  });

  it("an end that fails in time rejects, and the log says nothing", async () => {
    const { bound, warn } = boundOf(seconds(30));
    const failure = new ExecutionError.CompensationFailed({ failures: [] });

    await expect(bound.within(TREE, () => Promise.reject(failure), "late")).rejects.toBe(failure);
    expect(bound.isPending).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it("answers at the bound, not before; the end goes on, and its success is told nobody", async () => {
    const { bound, clock, warn } = boundOf(seconds(30));
    const { end, done } = endOf<string>();
    const answers = seen(bound.within(TREE, end, "late"));

    await clock.advance(seconds(29));
    expect(answers).toEqual([]);
    expect(bound.isPending).toBe(false);
    await clock.advance(seconds(1));
    expect(answers).toEqual(["late"]);
    expect(bound.isPending).toBe(true);
    done("ended");
    await clock.advance(seconds(1));
    expect(answers).toEqual(["late"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("a failure after the answer rejects nothing: one warning names the execution and the failure's code", async () => {
    const { bound, clock, warn } = boundOf(seconds(30));
    const { end, failed } = endOf<string>();
    const answers = seen(bound.within(TREE, end, "late"));
    await clock.advance(seconds(30));

    failed(new ExecutionError.CompensationFailed({ failures: [] }));
    await clock.advance(seconds(1));

    expect(answers).toEqual(["late"]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "compensation.failed-after-cancel",
      expect.stringMatching(/execution run-1 failed \(execution\.compensation-failed\)/),
      { executionId: "run-1", tenantId: "acme" },
    );
  });

  it("is one for all the ends of a cancel: a second one has what the first left", async () => {
    const { bound, clock } = boundOf(seconds(30));
    const first = endOf<string>();
    const answers = seen(bound.within(TREE, first.end, "late"));
    await clock.advance(seconds(20));
    first.done("ended");
    await clock.advance(seconds(1));
    expect(answers).toEqual(["ended"]);

    const second = seen(bound.within(TREE, endOf<string>().end, "late"));
    await clock.advance(seconds(8));
    expect(second).toEqual([]);
    await clock.advance(seconds(1));
    expect(second).toEqual(["late"]);
    // past the bound: at once
    expect(await bound.within(TREE, endOf<string>().end, "late")).toBe("late");
  });

  it("is 15 s where the application says nothing, and a late failure needs no log", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const { bound, clock } = boundOf();
      const { end, failed } = endOf<string>();
      const answers = seen(bound.within(TREE, end, "late"));

      await clock.advance(seconds(14));
      expect(answers).toEqual([]);
      await clock.advance(seconds(1));
      expect(answers).toEqual(["late"]);
      failed(new Error("late"));
      await clock.advance(seconds(1));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("a tree that is left makes the answer pending", () => {
    const { bound } = boundOf(seconds(30));
    bound.leave();
    expect(bound.isPending).toBe(true);
  });

  it("a held-for-calls error returns late and marks the bound pending", async () => {
    const { bound } = boundOf(seconds(30));
    const held = new ExecutionError.HoldUndoBlocked({
      message: "held",
      cause: new CallOutcomeUnknownError([]),
    });

    expect(await bound.within(TREE, () => Promise.reject(held), "late")).toBe("late");
    expect(bound.isPending).toBe(true);
  });

  it("a compensation config without a log still handles a late failure", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const clock = new VirtualClock();
      const moving = vi.fn(<T>(move: Promise<T>): Promise<T> => move);
      const bound = new CancelBound({
        clock,
        live: { moving },
        deps: { compensation: { timeout: seconds(1) } },
      } as never);
      const { end, failed } = endOf<string>();
      const answers = seen(bound.within(TREE, end, "late"));

      await clock.advance(seconds(1));
      failed(new Error("late"));
      await clock.advance(seconds(1));
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(answers).toEqual(["late"]);
      expect(bound.isPending).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
