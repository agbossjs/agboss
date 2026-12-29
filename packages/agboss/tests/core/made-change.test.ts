/** #1626 (review r3, G2): an error that left a change under way is known as such; the same class thrown before is not. */
import { describe, expect, it } from "vitest";
import { AGBossError } from "../../src/core/errors.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import {
  changedNothing,
  duringChange,
  leftByChange,
  refusedStart,
  startRefused,
  withinChange,
} from "../../src/core/made-change.js";

const codeError = (code: string): AGBossError => {
  class CodedError extends AGBossError {
    static override readonly code = code;
  }
  return new CodedError(code);
};

const BEFORE_WRITE_CODES = [
  "app.stopping",
  "build.store-unavailable",
  "erasure.actor-key-missing",
  "erasure.cannot-cancel",
  "erasure.unknown-job",
  "execution.externally-paused",
  "execution.held",
  "execution.incompatible-resume",
  "execution.invalid-thread-id",
  "execution.role-forbidden",
  "execution.unknown-execution",
  "experiment.not-found",
  "history.not-configured",
  "hold.invalid-argument",
  "idempotency.invalid-key",
  "pause.channel-interpreter-missing",
  "pause.escalation-limit-exceeded",
  "pause.incompatible-target",
  "pause.invalid-timeout",
  "pause.own-execution",
  "pause.uninterpretable-reply",
  "pause.update-contended",
  "pause.working-calendar",
  "pause.wrong-respondent",
  "schedule.reason-not-maskable",
] as const;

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

  it("a throw that is no object or null cannot be marked, and is handed on as it is", () => {
    expect(duringChange("text")).toBe("text");
    expect(leftByChange("text")).toBe(false);
    expect(duringChange(null)).toBeNull();
    expect(leftByChange(null)).toBe(false);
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

  it.each(BEFORE_WRITE_CODES)("treats %s as raised before a write", (code) => {
    expect(changedNothing(codeError(code))).toBe(true);
    expect(changedNothing(duringChange(codeError(code)))).toBe(false);
  });
});

describe("#1609: a refusal of an execution's start", () => {
  it("is known by its mark, until it comes out of a run at work: a step may have met it", () => {
    const error = new Error("no budget left");
    expect(startRefused(error)).toBe(false);
    expect(refusedStart(error)).toBe(error);
    expect(startRefused(error)).toBe(true);
    expect(startRefused(new Error("no budget left"))).toBe(false);
    duringChange(error);
    expect(startRefused(error)).toBe(false);
  });

  it("a throw that is no object cannot be marked, and is handed on as it is", () => {
    expect([refusedStart("text"), refusedStart(null)]).toEqual(["text", null]);
    expect([startRefused("text"), startRefused(null), startRefused(undefined)]).toEqual([
      false,
      false,
      false,
    ]);
  });
});
