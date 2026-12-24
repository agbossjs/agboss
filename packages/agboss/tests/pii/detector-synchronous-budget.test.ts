/**
 * Review 0.1.4 (PR 1774, I5): a detector that answers at once never lets a timer run, so its deadline and the walk's budget
 * are held against the time it took, between two strings, and the event loop gets its turns. One call that blocks cannot be
 * interrupted: it is told when it returns.
 */
import { describe, expect, it, vi } from "vitest";
import { PiiAction, type PiiMatch } from "../../src/index.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { WALK_BUDGET_TIMEOUTS } from "../../src/pii/bounded-walk.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ms } from "../../src/units/index.js";

/** A clock that a detector moves by blocking: its sleeps never end, as no timer fires while the loop is held. */
class HeldClock extends VirtualClock {
  #blocked = 0;

  block(time: number): void {
    this.#blocked += time;
  }

  override monotonicNow(): number {
    return super.monotonicNow() + this.#blocked;
  }
}

/** The mask of a detector that blocks for `took(text)` milliseconds under a `timeout` of 50. */
function blocking(took: (text: string) => number) {
  const clock = new HeldClock();
  const asked: string[] = [];
  const onFailed = vi.fn();
  const findMatches = (text: string): readonly PiiMatch[] => {
    asked.push(text);
    clock.block(took(text));
    return [];
  };
  const meta = {
    name: "blocking-pii-policy",
    action: PiiAction.mask(),
    timeout: ms(50),
    deps: [],
  } as const;
  const set = new PiiPolicySet(
    [runtimePolicyOf({ meta, instance: { findMatches }, key: "k", clock })],
    "field-key",
  );
  return { asked, onFailed, mask: observabilityMaskOf(set, undefined, clock, undefined, onFailed) };
}

const lines = (count: number): string[] =>
  Array.from({ length: count }, (_, at) => `line ${String(at)}`);

describe("a detector that answers at once and is slow", () => {
  it("is stopped at the walk's budget: the rest is MASK_FAILED and told", async () => {
    const { mask, asked, onFailed } = blocking(() => 5);
    const within = (WALK_BUDGET_TIMEOUTS * 50) / 5;

    const masked = (await mask.value(lines(1000))) as string[];

    expect(asked).toHaveLength(within);
    expect(masked.slice(0, within)).toEqual(lines(within));
    expect(masked.slice(within).every((text) => text === MASK_FAILED)).toBe(true);
    expect(onFailed).toHaveBeenCalledExactlyOnceWith(1000 - within);
  });

  it("whose one call ran past its deadline is taken as stuck when it returns", async () => {
    const { mask, asked, onFailed } = blocking((text) => (text === "line 1" ? 51 : 0));

    expect(await mask.value(lines(4))).toEqual(["line 0", MASK_FAILED, MASK_FAILED, MASK_FAILED]);
    expect(asked).toEqual(["line 0", "line 1"]);
    expect(onFailed).toHaveBeenCalledExactlyOnceWith(3);
  });

  it("whose call took its whole deadline and no more is not", async () => {
    const { mask } = blocking((text) => (text === "line 1" ? 50 : 0));

    expect(await mask.value(lines(4))).toEqual(lines(4));
  });

  it("gives the event loop its turns while the walk goes on", async () => {
    const { mask } = blocking(() => 5);
    let turns = 0;
    let isOver = false;
    const count = (): void => {
      turns += 1;
      if (!isOver) setImmediate(count);
    };
    setImmediate(count);

    await mask.value(lines(100));
    isOver = true;

    // 500 ms of work: a turn at least every 20 ms or so
    expect(turns).toBeGreaterThanOrEqual(20);
  });
});
