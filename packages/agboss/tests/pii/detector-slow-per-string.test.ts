/**
 * Review 0.1.4 (pii-storage I-4): the deadline of a project's detector is one string's, not the walk's — a detector
 * that is only slow (20 ms) masks a record of hundreds of strings — and whatever is given up on is told, never silent.
 */
import { describe, expect, it, vi } from "vitest";
import { PiiAction } from "../../src/index.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import type { PiiPolicyMeta } from "../../src/pii/pii-policy.decorator.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ms } from "../../src/units/index.js";

function slowSet(clock: VirtualClock, delay: number, isStuck = false): PiiPolicySet {
  const meta: PiiPolicyMeta = { name: "slow-pii-policy", action: PiiAction.mask(), deps: [] };
  const findMatches = () =>
    isStuck ? new Promise<never>(() => undefined) : clock.sleep(ms(delay)).then(() => []);
  return new PiiPolicySet(
    [runtimePolicyOf({ meta, instance: { findMatches }, key: "k", clock })],
    "field-key",
  );
}

/** Advances the virtual clock by `step` until `walked` settles. */
async function driven<T>(clock: VirtualClock, walked: Promise<T>, step: number): Promise<T> {
  const state = { isDone: false };
  void walked.finally(() => {
    state.isDone = true;
  });
  for (let turn = 0; turn < 2000 && !state.isDone; turn += 1) {
    await clock.advance(ms(step));
    await new Promise((resolve) => setImmediate(resolve));
  }
  return walked;
}

describe("a slow project detector", () => {
  it("masks 300 strings of 20 ms each: no leaf is MASK_FAILED and nothing is told", async () => {
    const clock = new VirtualClock();
    const onFailed = vi.fn();
    const mask = observabilityMaskOf(slowSet(clock, 20), undefined, clock, undefined, onFailed);
    const strings = Array.from({ length: 300 }, (_, at) => `line ${String(at)}`);

    const masked = await driven(clock, mask.value({ steps: strings }), 20);

    expect(masked).toEqual({ steps: strings });
    expect(onFailed).not.toHaveBeenCalled();
  });

  it("a stuck detector fails closed and the failure is told with the count of strings", async () => {
    const clock = new VirtualClock();
    const onFailed = vi.fn();
    const mask = observabilityMaskOf(
      slowSet(clock, 0, true),
      undefined,
      clock,
      undefined,
      onFailed,
    );

    const masked = await driven(clock, mask.value({ steps: ["a", "b", "c"] }), 5000);

    expect(masked).toEqual({ steps: [MASK_FAILED, MASK_FAILED, MASK_FAILED] });
    expect(onFailed).toHaveBeenCalledExactlyOnceWith(3);
  });

  it("the walk has a total budget: past it the rest is MASK_FAILED at once and the failure is told", async () => {
    const clock = new VirtualClock();
    const onFailed = vi.fn();
    // each string answers inside its own 5 s deadline, but 40 of them take longer than the walk's budget
    const mask = observabilityMaskOf(slowSet(clock, 4000), undefined, clock, undefined, onFailed);
    const strings = Array.from({ length: 40 }, (_, at) => `line ${String(at)}`);

    const masked = (await driven(clock, mask.value(strings), 1000)) as string[];

    const kept = masked.filter((text) => text !== MASK_FAILED);
    expect(kept).toEqual(strings.slice(0, kept.length));
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(strings.length);
    expect(masked.slice(kept.length).every((text) => text === MASK_FAILED)).toBe(true);
    expect(onFailed).toHaveBeenCalledExactlyOnceWith(strings.length - kept.length);
  });
});
