/** #1621 — which entries a visit of an undo action is about, and whose effects its step got. */
import { describe, expect, it } from "vitest";
import {
  CompensationEntryStatus,
  CompensationStatus,
  type CompensationEntry,
} from "../../../src/flow/compensation.js";
import {
  isAllForeign,
  mixedText,
  type MixedEffects,
} from "../../../src/flow/runtime/compensation/foreign-effects.js";
import { isUndoTarget } from "../../../src/flow/runtime/compensation/undo-target.js";
import { closedOf, entryOf } from "./fixtures/compensation-entries.js";

const FOREIGN: MixedEffects = { own: [], others: [{ name: "charge", executionId: "e-1" }] };
const { Committed } = CompensationEntryStatus;

const skipped = (entry: CompensationEntry): CompensationEntry => {
  const closed = closedOf(entry, CompensationStatus.Skipped);
  const { others } = FOREIGN;
  return closed.undo === undefined
    ? closed
    : { ...closed, undo: { ...closed.undo, skipped: { otherSteps: [], others } } };
};

describe("isUndoTarget", () => {
  it.each([
    ["an open entry", entryOf("k"), true],
    ["a committed one of own effects", entryOf("k", { status: Committed }), false],
    ["a committed one with another's", entryOf("k", { status: Committed, foreign: FOREIGN }), true],
    ["a failed step's", entryOf("k", { status: Committed, isFailedStep: true }), true],
    ["one that was undone", closedOf(entryOf("k")), false],
    ["one whose undo was skipped", skipped(entryOf("k", { foreign: FOREIGN })), true],
    ["one whose undo ran on the side path", entryOf("k", { isUndoSettled: true }), false],
    ["one whose undo a visit skipped", entryOf("k", { undoSkipped: FOREIGN }), true],
    ["a child's", entryOf("k", { childPath: ["child-workflow"] }), false],
    ["one of another undo action", entryOf("k", { compensator: "other-action" }), false],
  ] as const)("%s", (_what, entry, is) => {
    expect(isUndoTarget(entry, "release-room-action")).toBe(is);
  });
});

describe("isAllForeign", () => {
  it.each([
    ["none noted", undefined, false],
    ["all made by other executions", FOREIGN, true],
    ["an own one beside it", { ...FOREIGN, own: ["label"] }, false],
    ["one nobody knows the maker of", { own: [], others: [{ name: "charge" }] }, false],
  ] as const)("%s", (_what, foreign, is) => {
    expect(isAllForeign(foreign)).toBe(is);
  });
});

describe("mixedText", () => {
  it("names both sides, and whose the others are", () => {
    expect(
      mixedText({
        own: ["label"],
        others: [{ name: "charge", executionId: "e-1" }, { name: "fee" }],
      }),
    ).toBe(
      "its own effects: label; not its own: charge, made by execution e-1; fee, made by an execution the store does not name",
    );
  });
});
