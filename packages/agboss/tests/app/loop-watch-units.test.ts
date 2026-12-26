import { describe, expect, it, vi } from "vitest";
import { RENEW_BOUND, RENEW_EVERY } from "../../src/app/lease-fence.js";
import { LoopWatch } from "../../src/app/loop-watch.js";
import { waitOf, type Clock } from "../../src/infrastructure/clock.js";
import { seconds } from "../../src/units/index.js";
import { VirtualClock } from "../../src/testing/clock.js";

const MOST_STILL = RENEW_BOUND / 2;
const BEAT = seconds(1);

function splitClock() {
  let monotonic = 0;
  let wall = 0;
  const sleeps: number[] = [];
  const clock: Clock = {
    now: () => new Date(wall),
    monotonicNow: () => monotonic,
    sleep: (ms, signal) => {
      sleeps.push(ms);
      return new Promise((resolve) => {
        if (signal?.aborted === true) {
          resolve();
          return;
        }
        signal?.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
      });
    },
  };
  return {
    clock,
    sleeps,
    advanceMonotonic: (ms: number) => {
      monotonic += ms;
    },
    advanceWall: (ms: number) => {
      wall += ms;
    },
  };
}

describe("LoopWatch", () => {
  it("notices stalls on hasRun even without due, and treats boundary as running", () => {
    const { clock, advanceMonotonic } = splitClock();
    const watch = new LoopWatch(clock, new AbortController().signal);

    advanceMonotonic(RENEW_EVERY + MOST_STILL);
    expect(watch.hasRun).toBe(true);

    advanceMonotonic(RENEW_EVERY + MOST_STILL + 1);
    expect(watch.hasRun).toBe(false);
  });

  it("uses whichever clock moved farther (wall jump detects suspended host)", () => {
    const wallOnly = splitClock();
    const watchWall = new LoopWatch(wallOnly.clock, new AbortController().signal);
    wallOnly.advanceWall(RENEW_EVERY + MOST_STILL + 1);
    expect(watchWall.hasRun).toBe(false);

    const monoOnly = splitClock();
    const watchMono = new LoopWatch(monoOnly.clock, new AbortController().signal);
    monoOnly.advanceMonotonic(RENEW_EVERY + MOST_STILL + 1);
    expect(watchMono.hasRun).toBe(false);
  });

  it("starts a single beat loop on due and uses BEAT as the expected interval", () => {
    const { clock, sleeps, advanceMonotonic } = splitClock();
    const watch = new LoopWatch(clock, new AbortController().signal);

    watch.due();
    watch.due();
    expect(sleeps).toEqual([BEAT]);

    advanceMonotonic(BEAT + MOST_STILL + 1);
    expect(watch.hasRun).toBe(false);

    watch.answered(waitOf(100));
    expect(watch.hasRun).toBe(true);
    expect(watch.isUnansweredAwake).toBe(false);
  });

  it("starts beating when answered(undefined) arrives without a prior due()", async () => {
    const clock = new VirtualClock();
    const sleep = vi.spyOn(clock, "sleep");
    const stop = new AbortController();
    const watch = new LoopWatch(clock, stop.signal);

    watch.answered(undefined);
    expect(watch.isUnansweredAwake).toBe(true);
    expect(sleep).toHaveBeenCalledWith(BEAT, expect.any(AbortSignal));

    stop.abort();
    await clock.advance(BEAT);
  });
});
