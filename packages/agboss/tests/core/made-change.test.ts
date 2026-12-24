/** #1626 (review r3, G2): an error that left a change under way is known as such; the same class thrown before is not. */
import { describe, expect, it } from "vitest";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import {
  changedNothing,
  duringChange,
  leftByChange,
  withinChange,
} from "../../src/core/made-change.js";

describe("#1626 G2: an error that came once a change had begun", () => {
  it("is the same error, marked; an answer passes through", async () => {
    const error = new Error("late");
    expect(leftByChange(error)).toBe(false);
    await expect(withinChange(() => Promise.reject(error))).rejects.toBe(error);
    expect(leftByChange(error)).toBe(true);
    expect(leftByChange(new Error("late"))).toBe(false);
    expect(await withinChange(() => Promise.resolve(7))).toBe(7);
    const frozen = Object.freeze(new Error("frozen"));
    expect(duringChange(frozen)).toBe(frozen);
    expect(leftByChange(frozen)).toBe(true);
  });

  it("a throw that is no object cannot be marked, and is handed on as it is", () => {
    expect(duringChange("text")).toBe("text");
    expect(leftByChange("text")).toBe(false);
  });
});

describe("#1626 L1: what is known to have changed nothing", () => {
  const refusal = () => new PauseError.UnknownPause({ message: "no such pause" });

  it("a refusal raised before a write; not the same one thrown after it, nor an error nobody knows", () => {
    expect(changedNothing(refusal())).toBe(true);
    expect(changedNothing(duringChange(refusal()))).toBe(false);
    expect(changedNothing(new Error("connection reset"))).toBe(false);
    expect(changedNothing(new PauseError.StepKeyMismatch({ message: "x" }))).toBe(false);
    expect(changedNothing({ code: "pause.closed" })).toBe(false);
  });
});
