/**
 * #1356 (cancel shard) — the errors of a stop and of a pause (#1341b, #1341c): a stop, a pause and the refusals of a write by
 * the tree's pause or stop, each with its code, name, message and the facts of the refused write.
 */
import { describe, expect, it } from "vitest";
import {
  ExecutionPauseFencedError,
  ExecutionPausedError,
  ExecutionStopFencedError,
  ExecutionStoppedError,
  isPause,
} from "../../src/app/lease-stopped.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";

describe("#1356: a stop and a pause", () => {
  it("a stop is a cancel with its own code, name and message, the options it is given winning", () => {
    const error = new ExecutionStoppedError();
    expect(error).toBeInstanceOf(ExecutionCancelledError);
    expect(error.name).toBe("ExecutionStoppedError");
    expect(error.message).toBe("the execution was stopped");
    expect(ExecutionStoppedError.code).toBe("execution.stopped");
    const given = new ExecutionStoppedError({ message: "mine", details: { reason: "r" } });
    expect(given.message).toBe("mine");
    expect(given.details).toStrictEqual({ reason: "r" });
  });

  it("a pause is a stop with its own code, name and message", () => {
    const error = new ExecutionPausedError();
    expect(error).toBeInstanceOf(ExecutionStoppedError);
    expect(error.name).toBe("ExecutionPausedError");
    expect(error.message).toBe("the execution was paused");
    expect(ExecutionPausedError.code).toBe("execution.paused");
    expect(new ExecutionPausedError({ message: "mine" }).message).toBe("mine");
  });

  it("is a pause for a pause, and for what a pause caused, never for a stop", () => {
    const pause = new ExecutionPausedError();
    expect(isPause(pause)).toBe(true);
    expect(isPause(new Error("x", { cause: new Error("y", { cause: pause }) }))).toBe(true);
    expect(isPause(new ExecutionStoppedError())).toBe(false);
    expect(isPause("paused")).toBe(false);
  });

  it("walks past the default 4096-link cause limit when checking for a pause", () => {
    let wrapped: Error = new ExecutionPausedError();
    for (let i = 0; i < 4100; i += 1) wrapped = new Error(`wrap-${String(i)}`, { cause: wrapped });
    expect(isPause(wrapped)).toBe(true);
  });
});

describe("#1356: a write refused by the tree's pause or stop", () => {
  const key = {
    scopeKey: "acme:lease-1",
    tenantId: "acme",
    leaseExecutionId: "lease-1",
    rootExecutionId: "root-1",
    token: 4,
    name: "charge",
  };
  const { rootExecutionId: _root, ...withoutRoot } = key;

  it("a pause's names the write, its scope, tokens and the root", () => {
    const error = ExecutionPauseFencedError.of(key);
    expect(error).toBeInstanceOf(ExecutionPausedError);
    expect(error.name).toBe("ExecutionPauseFencedError");
    expect(error.code).toBe("execution.paused.fenced");
    expect(ExecutionPauseFencedError.code).toBe("execution.paused.fenced");
    expect(error.message).toBe(
      '"charge" of execution root-1 was refused: its tree is being paused — nothing was written or sent',
    );
    expect(error).toMatchObject({
      scopeKey: "acme:lease-1",
      tenantId: "acme",
      rootExecutionId: "root-1",
      leaseExecutionId: "lease-1",
      token: 4,
      effect: "charge",
    });
    expect(isPause(error)).toBe(true);
  });

  it("a stop's names the write, its scope, tokens and the root", () => {
    const error = ExecutionStopFencedError.of(key);
    expect(error).toBeInstanceOf(ExecutionStoppedError);
    expect(error.name).toBe("ExecutionStopFencedError");
    expect(error.code).toBe("execution.stopped.fenced");
    expect(ExecutionStopFencedError.code).toBe("execution.stopped.fenced");
    expect(error.message).toBe(
      '"charge" of execution root-1 was refused: its tree\'s stop was requested — nothing was written or sent',
    );
    expect(error).toMatchObject({
      scopeKey: "acme:lease-1",
      tenantId: "acme",
      rootExecutionId: "root-1",
      leaseExecutionId: "lease-1",
      token: 4,
      effect: "charge",
    });
    expect(isPause(error)).toBe(false);
  });

  it("the root is the lease's execution when the key names none", () => {
    expect(ExecutionPauseFencedError.of(withoutRoot).rootExecutionId).toBe("lease-1");
    expect(ExecutionStopFencedError.of(withoutRoot).rootExecutionId).toBe("lease-1");
  });

  it("keeps the cause it is given", () => {
    const cause = new Error("driver");
    const options = {
      scopeKey: "acme:lease-1",
      tenantId: "acme",
      rootExecutionId: "root-1",
      leaseExecutionId: "lease-1",
      token: 4,
      effect: "charge",
      cause,
    };
    expect(new ExecutionPauseFencedError(options).cause).toBe(cause);
    expect(new ExecutionStopFencedError(options).cause).toBe(cause);
  });
});
