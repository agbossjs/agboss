import type { Milliseconds } from "../units/index.js";
import type { Clock, ClockTimeout } from "./clock.js";

/** A timeout that starts anew whenever the work it guards moves on. */
export interface IdleTimeout extends ClockTimeout {
  /** The work moved on: the wait starts anew. */
  readonly moved: () => void;
}

/**
 * A timeout on a clock that ends a stall, not slow work (#1400): its signal aborts with `reason()` once `limit` has
 * passed since the start or the last `moved()`.
 */
export function idleTimeoutOn(clock: Clock, limit: Milliseconds, reason: () => Error): IdleTimeout {
  const stalled = new AbortController();
  const released = new AbortController();
  let movedAt = clock.monotonicNow();
  const watch = async (): Promise<void> => {
    let left: number = limit;
    // one sleep for all that moved during it: a large file moves thousands of times
    while (left > 0) {
      await clock.sleep(left as Milliseconds, released.signal);
      if (released.signal.aborted) return;
      left = movedAt + limit - clock.monotonicNow();
    }
    stalled.abort(reason());
  };
  void watch();
  return {
    signal: stalled.signal,
    moved: () => {
      movedAt = clock.monotonicNow();
    },
    release: () => {
      released.abort();
    },
  };
}
