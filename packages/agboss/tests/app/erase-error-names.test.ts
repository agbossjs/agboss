/** #1471 — each erasure error is known by its exact code and name: a catch, a log line and an API answer read them. */
import { describe, expect, it } from "vitest";
import {
  ActorKeyMismatchError,
  ActorKeyMissingError,
  EffectErasedError,
  ErasureInProgressError,
} from "../../src/core/erasure-errors.js";

describe("#1471: the erasure errors name themselves", () => {
  it.each([
    [ErasureInProgressError, "execution.erasure-in-progress", "ErasureInProgressError"],
    [EffectErasedError, "idempotency.erased", "EffectErasedError"],
    [ActorKeyMismatchError, "erasure.actor-key-mismatch", "ActorKeyMismatchError"],
    [ActorKeyMissingError, "erasure.actor-key-missing", "ActorKeyMissingError"],
  ] as const)("%o", (Kind, code, name) => {
    const error = new Kind();
    expect(Kind.code).toBe(code);
    expect(error.code).toBe(code);
    expect(error.name).toBe(name);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain(name);
  });
});
