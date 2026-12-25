/** #1763 — what an undo that cannot go on does to its tree, one rule at a time. */
import { describe, expect, it, vi } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import {
  adviceOf,
  endedOrHeld,
  heldUndoOutputOf,
  isFrozenAtRest,
  isLeftToItsHold,
  isUndoHeld,
  UNDO_HELD_KEY,
  undoHeld,
} from "../../src/app/held-undo.js";
import { damagedCall } from "../../src/app/hold-reason.js";
import { RequiredInputMissingError } from "../../src/flow/runtime/hold-errors.js";
import {
  CANCEL_REQUEST_KEY,
  HELD_STOP_KEY,
  interruptCauseOf,
} from "../../src/app/interrupt-requests.js";

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const STATE = { tenantId: "acme", runId: "root-1", threadId: "t-1", startedVersion: "1" } as never;
const locked = damagedCall(new Error("cut"));
const blocked = new ExecutionError.HoldUndoBlocked({ message: "held", cause: locked });
const unreadable = new ExecutionError.HoldUndoBlocked({ message: "no checkpoint" });

function partsOf(marks: object, keys: Readonly<Record<string, unknown>> = {}) {
  const save = vi.fn(() => Promise.resolve(true));
  const parts = {
    leases: {
      pauseOf: () => Promise.resolve(marks),
      isCancelRequested: () => Promise.resolve(true),
      markedOf: () => Promise.resolve({ isCancelRequested: true }),
    },
    trees: {
      findByIdInTree: (_tree: unknown, key: string) => Promise.resolve(keys[key]),
      saveIfAbsentInTree: save,
    },
  } as never;
  return { parts, save };
}
const HOLD = { hold: { reason: "checkpoint-unreadable" } };
const PAUSE = { pause: { isExternallyPaused: true } };
const HELD_UNDO = { [UNDO_HELD_KEY]: { reason: "checkpoint-unreadable" } };
const CANCELLED = { [CANCEL_REQUEST_KEY]: { requestedAt: "", ownerId: null } };

describe("#1763: an undo that cannot go on", () => {
  it("is told from an undo refused before it began, and from any other error", () => {
    expect(isUndoHeld(blocked)).toBe(true);
    expect(isUndoHeld(unreadable)).toBe(false);
    expect(isUndoHeld(locked)).toBe(false);
  });

  it("an error that is no hold is thrown on, nothing written", async () => {
    const lost = new ExecutionLeaseLostError({ rootExecutionId: "root-1" });
    const { parts, save } = partsOf({});
    await expect(undoHeld(parts, STATE, {} as never, lost)).rejects.toBe(lost);
    expect(save).not.toHaveBeenCalled();
    await expect(heldUndoOutputOf(parts, STATE, lost)).rejects.toBe(lost);
    await expect(heldUndoOutputOf(parts, STATE, unreadable)).rejects.toBe(unreadable);
  });

  it("#1757: only a list stored under another order sends the operator to the earlier release", () => {
    const missing = { node: "undo-action", field: "notes", producers: [] };
    const stored = new RequiredInputMissingError({ ...missing, isStoredOtherwise: true });
    const absent = new RequiredInputMissingError(missing);

    expect(adviceOf(stored)).toMatch(/release that started it, under the same locale.*app\.stop/);
    expect(adviceOf(new Error("wrapped", { cause: stored }))).toBe(adviceOf(stored));
    expect(adviceOf(absent)).toMatch(/a lifted hold comes back.*app\.stop/);
    expect(adviceOf(absent)).not.toMatch(/earlier|release that started it/);
    expect(adviceOf(locked)).toMatch(/restore the PII secret or the row/);
  });

  it("a sweep takes it for done with for now, and rejects with anything else", async () => {
    await expect(endedOrHeld(Promise.resolve("ended"))).resolves.toBeUndefined();
    await expect(endedOrHeld(Promise.reject(blocked))).resolves.toBeUndefined();
    await expect(endedOrHeld(Promise.reject(unreadable))).rejects.toBe(unreadable);
  });

  it.each([
    ["not held", {}, { ...HELD_UNDO, ...CANCELLED }, false],
    ["held before its cancel", HOLD, CANCELLED, false],
    ["held by its undo", HOLD, { ...HELD_UNDO, ...CANCELLED }, true],
    [
      "stopped while held by its undo",
      HOLD,
      { ...HELD_UNDO, ...CANCELLED, [HELD_STOP_KEY]: { kind: "stop", mode: "after-step" } },
      false,
    ],
  ] as const)("a tree %s is left to its hold by a sweep: %#", async (_, marks, keys, isLeft) => {
    expect(await isLeftToItsHold(partsOf(marks, keys).parts, TREE, "t-1")).toBe(isLeft);
  });

  it("a stop asked while held that cannot be read is never taken for none: nothing says what to end the tree with", async () => {
    const { parts } = partsOf(HOLD, CANCELLED);
    const down = new Error("the store is down");
    const trees = {
      findByIdInTree: (_tree: unknown, key: string) =>
        key === HELD_STOP_KEY ? Promise.reject(down) : Promise.resolve(CANCELLED[key as never]),
    };
    const read = { ...(parts as object), trees } as never;
    await expect(interruptCauseOf(read, TREE, "t-1")).rejects.toBe(down);
  });

  it.each([
    ["nothing", {}, {}, false],
    ["a pause", PAUSE, {}, true],
    ["a hold", HOLD, HELD_UNDO, true],
    ["a pause made before its undo was held", PAUSE, HELD_UNDO, false],
  ] as const)("%s freezes a tree at rest: %#", async (_, marks, keys, isFrozen) => {
    expect(await isFrozenAtRest(partsOf(marks, keys).parts, TREE)).toBe(isFrozen);
  });
});
