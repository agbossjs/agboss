/** #1861 — an end by a stop or a cancel stays one when it is read back from a durable record; any other failure does not become one. */
import { describe, expect, it } from "vitest";
import { ExecutionStoppedError } from "../../../src/app/lease-stopped.js";
import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
import { durableErrorOf, RecordedError, recordedErrorOf } from "../../../src/core/error-record.js";
import { ExecutionCancelledError } from "../../../src/core/errors.js";
import { recordedEndOf } from "../../../src/flow/runtime/recorded-end.js";

function readBack(error: Error): Error {
  const recorded = recordedErrorOf(JSON.parse(JSON.stringify(durableErrorOf(error))));
  if (recorded === undefined) throw new Error("the record was not read back");
  return recordedEndOf(recorded);
}

describe("#1861: recordedEndOf", () => {
  it("a stop is a stop, with its message and the record as its cause", () => {
    const end = readBack(new ExecutionStoppedError({ message: "wind down" }));
    expect(end).toBeInstanceOf(ExecutionStoppedError);
    expect(end.message).toBe("wind down");
    expect(end.cause).toBeInstanceOf(RecordedError);
  });

  it("a cancel is a cancel and no stop", () => {
    const end = readBack(new ExecutionCancelledError({ message: "enough" }));
    expect(end).toBeInstanceOf(ExecutionCancelledError);
    expect(end).not.toBeInstanceOf(ExecutionStoppedError);
  });

  it("any other failure stays the record of itself", () => {
    const end = readBack(new Error("the desk is closed"));
    expect(end).toBeInstanceOf(RecordedError);
    expect(end).not.toBeInstanceOf(ExecutionCancelledError);
    expect(ExecutionError.CancelFenced.code).toBe("execution.cancelled.fenced");
  });
});
