/**
 * #633 (undo shard) — the reserved keys of an undo read and written at their boundary
 * (`unwinding-marks.ts`): a child's failure claim under its own key, a mark kept with its error's
 * record only when it has one, a value the framework did not write read as none, and a done
 * undo's mark read back only onto an entry still open.
 */
import { describe, expect, it } from "vitest";
import { ExecutionCancelledError } from "../../../src/core/errors.js";
import { CompensationEntryStatus, CompensationReason } from "../../../src/flow/compensation.js";
import { CompensationStatus } from "../../../src/flow/compensation.js";
import { asGivenUp, isGivenUpEnd } from "../../../src/flow/runtime/given-up.js";
import {
  causeOfMark,
  childFailureKeyOf,
  childUnwindingKeyOf,
  compensatedKeyOf,
  markFromStore,
  markUndone,
  markUnwinding,
  markValueOf,
  unwindingAbove,
  unwindingMarkOf,
  unwindingOf,
  withUndoneMarks,
  UNWINDING_KEY,
} from "../../../src/flow/runtime/compensation/unwinding-marks.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { closedOf, entryOf, TREE } from "./fixtures/compensation-entries.js";

const storeOf = () => new InMemoryExecutionTreeRepository(new InMemoryDatabase());

describe("#633: the marks' keys", () => {
  it("a child's failure is claimed under @agboss/child-failure:<childExecutionId>", () => {
    expect(childFailureKeyOf("child-7")).toBe("@agboss/child-failure:child-7");
  });
});

describe("#633: a mark at the store's boundary", () => {
  it("a mark without an error's record is kept and read back without one", async () => {
    const trees = storeOf();
    const cause = { name: "Error", message: "declined" };
    await markUnwinding(
      { trees, tree: TREE, key: UNWINDING_KEY },
      { reason: CompensationReason.ExecutionFailed, cause },
    );

    const mark = await unwindingOf(trees, TREE, UNWINDING_KEY);

    expect(mark).toStrictEqual({ reason: CompensationReason.ExecutionFailed, cause });
  });

  it.each([
    ["an array", [{ reason: CompensationReason.ExecutionFailed }]],
    [
      "a cause without a text name",
      { reason: "execution-failed", cause: { name: 1, message: "m" } },
    ],
    ["a cause without a text message", { reason: "execution-failed", cause: { name: "n" } }],
  ])("%s: no mark", async (_case, value) => {
    const trees = storeOf();
    await trees.saveIfAbsentInTree(TREE, UNWINDING_KEY, value);

    expect(await unwindingOf(trees, TREE, UNWINDING_KEY)).toBeUndefined();
  });
});

describe("#633: a store that hands back live values", () => {
  it("a null value is no mark", async () => {
    const trees = { findByIdInTree: () => Promise.resolve(null) };

    expect(await unwindingOf(trees as never, TREE, UNWINDING_KEY)).toBeUndefined();
  });

  it("an array is no mark, even one that carries a mark's fields", async () => {
    const value = Object.assign([], {
      reason: CompensationReason.ExecutionFailed,
      cause: { name: "Error", message: "declined" },
    });
    const trees = { findByIdInTree: () => Promise.resolve(value) };

    expect(await unwindingOf(trees as never, TREE, UNWINDING_KEY)).toBeUndefined();
  });
});

describe("#633: a done undo's mark read back", () => {
  const done = {
    compensator: "release-room-action",
    schemaHash: null,
    reason: CompensationReason.ExecutionFailed,
    startedAt: "2026-10-20T12:00:00.000Z",
    endedAt: "2026-10-20T12:00:01.000Z",
  };

  it.each([
    ["no compensator's name", { ...done, compensator: 7 }],
    ["no start", { ...done, startedAt: undefined }],
    ["no end", { ...done, endedAt: undefined }],
  ])("a mark with %s: the entry stays open", async (_case, value) => {
    const trees = storeOf();
    await trees.saveIfAbsentInTree(TREE, compensatedKeyOf("k-1"), value as never);

    const [read] = await withUndoneMarks({ trees, tree: TREE }, [entryOf("k-1")]);

    expect(read?.status).toBe(CompensationEntryStatus.Open);
  });

  it("a committed entry stays committed, whatever its key's mark says", async () => {
    const trees = storeOf();
    await markUndone({ trees, tree: TREE }, closedOf(entryOf("k-1")));
    const committed = entryOf("k-1", { status: CompensationEntryStatus.Committed });

    expect(await withUndoneMarks({ trees, tree: TREE }, [committed])).toEqual([committed]);
  });

  it("preserves isGivenUp and undoId across unwindingMarkOf, markValueOf, markFromStore, and causeOfMark", () => {
    const givenUp = asGivenUp(new ExecutionCancelledError({ message: "child dropped" }));
    const mark = unwindingMarkOf(givenUp);
    expect(mark.isGivenUp).toBe(true);

    const withoutUndoId = markValueOf(mark);
    expect(
      typeof withoutUndoId === "object" && withoutUndoId !== null && "undoId" in withoutUndoId,
    ).toBe(false);

    const withUndoId = markValueOf({ ...mark, undoId: "undo-9" });
    expect(withUndoId).toMatchObject({ undoId: "undo-9", isGivenUp: true });
    expect(markFromStore(withUndoId)).toMatchObject({ isGivenUp: true, undoId: "undo-9" });
    expect("undoId" in (markFromStore(Object.assign({}, withUndoId, { undoId: 99 })) ?? {})).toBe(
      false,
    );

    const rebuilt = causeOfMark({
      reason: CompensationReason.ExecutionCancelled,
      cause: { name: "ExecutionCancelledError", message: "stopped here" },
      isGivenUp: true,
    });
    expect(rebuilt).toBeInstanceOf(ExecutionCancelledError);
    expect(rebuilt.message).toBe("stopped here");
    expect(isGivenUpEnd(rebuilt)).toBe(true);
  });

  it("unwindingAbove reports tree, child, or undefined", async () => {
    const trees = storeOf();
    expect(await unwindingAbove(trees, TREE, "child-1")).toBeUndefined();

    await markUnwinding(
      { trees, tree: TREE, key: childUnwindingKeyOf("child-1") },
      { reason: CompensationReason.ExecutionCancelled, cause: { name: "E", message: "m" } },
    );
    expect(await unwindingAbove(trees, TREE, "child-1")).toBe("child");

    await markUnwinding(
      { trees, tree: TREE, key: UNWINDING_KEY },
      { reason: CompensationReason.ExecutionFailed, cause: { name: "E", message: "m" } },
    );
    expect(await unwindingAbove(trees, TREE, "child-1")).toBe("tree");
  });

  it("writes plain and skipped undo marks without mixing their fields", async () => {
    const trees = storeOf();
    const plain = closedOf(entryOf("plain"));
    await markUndone({ trees, tree: TREE }, plain);
    const plainRaw = await trees.findByIdInTree(TREE, compensatedKeyOf("plain"));
    expect(plainRaw).toBeDefined();
    expect(typeof plainRaw === "object" && plainRaw !== null && "skipped" in plainRaw).toBe(false);

    const skippedDetails = {
      otherSteps: [{ name: "charge", undo: "u-1" }],
      others: [{ name: "mail", executionId: "e-2" }],
    };
    const skippedEntry = closedOf(entryOf("skip-1"), CompensationStatus.Skipped);
    if (skippedEntry.undo === undefined) throw new Error("expected undo");
    await markUndone(
      { trees, tree: TREE },
      { ...skippedEntry, undo: { ...skippedEntry.undo, skipped: skippedDetails } },
    );
    expect(await trees.findByIdInTree(TREE, compensatedKeyOf("skip-1"))).toMatchObject({
      skipped: { own: [], ...skippedDetails },
    });

    const [readSkipped, readPlain] = await withUndoneMarks({ trees, tree: TREE }, [
      entryOf("skip-1"),
      entryOf("plain"),
    ]);
    expect(readSkipped?.undo).toMatchObject({
      status: CompensationStatus.Skipped,
      skipped: skippedDetails,
    });
    expect(readPlain?.undo?.status).toBe(CompensationStatus.Compensated);
    expect(readPlain?.undo !== undefined && "skipped" in readPlain.undo).toBe(false);
  });

  it("defaults missing otherSteps to [] and rejects invalid skipped undo marks", async () => {
    const trees = storeOf();
    await trees.saveIfAbsentInTree(TREE, compensatedKeyOf("skip-no-steps"), {
      ...done,
      skipped: { own: [], others: [{ name: "mail", executionId: "e-2" }] },
    });
    const [readNoSteps] = await withUndoneMarks({ trees, tree: TREE }, [entryOf("skip-no-steps")]);
    expect(readNoSteps?.undo?.skipped).toStrictEqual({
      otherSteps: [],
      others: [{ name: "mail", executionId: "e-2" }],
    });

    await trees.saveIfAbsentInTree(TREE, compensatedKeyOf("skip-bad"), {
      ...done,
      skipped: "corrupt",
    });
    const [readBad] = await withUndoneMarks({ trees, tree: TREE }, [entryOf("skip-bad")]);
    expect(readBad?.status).toBe(CompensationEntryStatus.Open);
  });
});
