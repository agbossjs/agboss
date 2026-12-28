/** The undos that ran before a tree's own, as its end counts them (`undos-before-end.ts`). */
import { describe, expect, it } from "vitest";
import { failedBefore } from "../../src/app/compensation/tree-failures.js";
import { endOf, recordsAtEnd } from "../../src/app/compensation/undos-before-end.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { errorRecordOf, RecordedError } from "../../src/core/error-record.js";
import {
  CompensationReason,
  CompensationStatus,
  type CompensationEntry,
} from "../../src/flow/compensation.js";
import { closedOf, entryOf, undoOf } from "../flow/runtime/fixtures/compensation-entries.js";

const none: ReadonlySet<string> = new Set();
const cancelled = new Error("cancelled");

const failedEntry = (
  key: string,
  over: Partial<CompensationEntry> = {},
  reason = CompensationReason.StepFailed,
): CompensationEntry => {
  const entry = entryOf(key, over);
  return {
    ...closedOf(entry),
    undo: { ...undoOf(entry, CompensationStatus.Failed), reason },
  };
};
const failedWith = (entry: CompensationEntry, cause: unknown = new Error("declined")) =>
  new ExecutionError.CompensationFailed({
    failures: entry.undo === undefined ? [] : [entry.undo],
    cause,
  });

describe("the failed undos before the end", () => {
  const paid = failedEntry("paid");

  it("one that failed counts; an open entry and one that was undone do not", () => {
    const entries = [entryOf("open"), closedOf(entryOf("undone")), paid];

    expect(failedBefore(cancelled, entries, none)).toEqual([paid.undo]);
  });

  it.each([
    ["the cause is that failure", failedWith(paid)],
    ["it stands below the cause", new Error("the step failed", { cause: failedWith(paid) })],
    ["the cause was read back from its record", new RecordedError(errorRecordOf(failedWith(paid)))],
  ])("%s: it is not told a second time", (_case, cause) => {
    expect(failedBefore(cause, [paid], none)).toEqual([]);
  });

  it("the cause is another entry's failed undo: this one still counts", () => {
    const cause = failedWith(failedEntry("other"));

    expect(failedBefore(cause, [paid], none)).toEqual([paid.undo]);
  });

  it("a side path's failed undo is its flow's, unless the end cut its visit off", () => {
    const side = failedEntry("side", {}, CompensationReason.SidePath);

    expect(failedBefore(cancelled, [side], none)).toEqual([]);
    expect(failedBefore(cancelled, [side], new Set(["side"]))).toEqual([side.undo]);
  });
});

describe("what the tree ends with", () => {
  const nothing = { closed: [], failures: [] };
  const side = failedEntry("side", {}, CompensationReason.SidePath);

  it.each([
    ["the visit's update is durable: its flow handled it", [side], none, []],
    ["the visit was cut off before its update", [entryOf("side")], none, ["side"]],
    ["the end waited for its undo", [], new Set(["side"]), ["side"]],
    ["no checkpoint says: its flow's", [], none, []],
  ] as const)("a held-back visit's undo failed, %s", (_case, known, awaited, told) => {
    const { error } = endOf("root-1", cancelled, { known, mirrored: [side], awaited }, nothing);

    const failures = error instanceof ExecutionError.CompensationFailed ? error.failures : [];
    expect(failures.map((undo) => undo.compensated.idempotencyKey)).toEqual(told);
    if (told.length === 0) expect(error).toBe(cancelled);
  });

  it("right after a takeover, nothing mirrored: a failed undo the checkpoint holds is told, once", () => {
    const paid = failedEntry("paid", { executionId: "child-1" });
    const before = { known: [paid], mirrored: [], awaited: none };

    const ended = endOf("root-1", cancelled, before, nothing);

    expect(ended.error).toMatchObject({ failures: [paid.undo], cause: cancelled });
    expect(ended.compensations).toEqual([paid.undo]);
  });

  it("appends skipped undo records after the tree's own compensation records", () => {
    const paid = failedEntry("paid");
    const skipped = failedEntry("skipped").undo;
    if (skipped === undefined) throw new Error("expected undo record");

    const ended = endOf(
      "root-1",
      cancelled,
      { known: [paid], mirrored: [], awaited: none },
      { closed: [], failures: [], skipped: [skipped] },
    );

    expect(ended.compensations).toEqual([paid.undo, skipped]);
  });

  it("a cause whose chain comes back to itself is read once", () => {
    const first = new Error("first");
    first.cause = new Error("second", { cause: first });
    const paid = failedEntry("paid");

    const { error } = endOf(
      "root-1",
      first,
      { known: [], mirrored: [paid], awaited: none },
      nothing,
    );

    expect(error).toMatchObject({ failures: [paid.undo], cause: first });
  });
});

describe("the records at the end", () => {
  it("what the root holds, every failure, then the end's own; each entry once", () => {
    const held = closedOf(entryOf("held", { executionId: "child-1", heldBy: "root-1" }));
    const childs = closedOf(entryOf("childs", { executionId: "child-1" }));
    const childsFailed = failedEntry("childs-failed", { executionId: "child-1" });
    const own = closedOf(entryOf("own"));
    const again = closedOf(entryOf("again"));
    const failed = failedBefore(cancelled, [childsFailed], none);

    const records = recordsAtEnd(
      "root-1",
      [entryOf("open"), held, childs, childsFailed, own, again],
      {
        closed: [again],
        failed,
      },
    );

    expect(records).toEqual([held.undo, childsFailed.undo, own.undo, again.undo]);
  });
});
