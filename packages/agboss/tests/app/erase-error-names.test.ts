/** #1471 — each erasure error is known by its exact code and name: a catch, a log line and an API answer read them. */
import { describe, expect, it } from "vitest";
import {
  ActorKeyMismatchError,
  ActorKeyMissingError,
  EffectErasedError,
  ErasureInProgressError,
  ForkSourceGoneError,
} from "../../src/core/erasure-errors.js";

describe("#1471: the erasure errors name themselves", () => {
  it.each([
    [ErasureInProgressError, "execution.erasure-in-progress", "ErasureInProgressError"],
    [EffectErasedError, "idempotency.erased", "EffectErasedError"],
    [ActorKeyMismatchError, "erasure.actor-key-mismatch", "ActorKeyMismatchError"],
    [ActorKeyMissingError, "erasure.actor-key-missing", "ActorKeyMissingError"],
    [ForkSourceGoneError, "execution.fork-source-gone", "ForkSourceGoneError"],
  ] as const)("%o", (Kind, code, name) => {
    const error = new Kind();
    expect(Kind.code).toBe(code);
    expect(error.code).toBe(code);
    expect(error.name).toBe(name);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain(name);
  });

  it("ForkSourceGoneError states why the fork was not started", () => {
    expect(new ForkSourceGoneError().message).toBe(
      "the source of this fork is no longer known here, so an erasure of it could not reach the fork: nothing was started",
    );
  });
});
