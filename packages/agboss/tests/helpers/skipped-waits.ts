import { vi } from "vitest";
import { SystemClock } from "../../src/infrastructure/clock.js";
import { seconds } from "../../src/units/index.js";

/**
 * For a test on the real clock that erases: the wait of an erasure for the holders of its trees' leases is skipped, and counts
 * in the clock's monotonic time. It is 30 s, a second at a time, that a test does not have. It alone is skipped: it sleeps in
 * the very turn in which it read the monotonic time. The wait for an undo is a second at a time as well, reads the time of
 * day, and stays real, as every other wait: an undo needs the time. Undone by `vi.restoreAllMocks()`.
 */
export function skipErasureWaits(): void {
  const real = SystemClock.prototype.sleep.bind(new SystemClock());
  const state = { waited: 0, hasJustRead: false };
  vi.spyOn(SystemClock.prototype, "monotonicNow").mockImplementation(() => {
    state.hasJustRead = true;
    queueMicrotask(() => {
      state.hasJustRead = false;
    });
    return performance.now() + state.waited;
  });
  vi.spyOn(SystemClock.prototype, "sleep").mockImplementation((delay, signal) => {
    if (delay !== seconds(1) || !state.hasJustRead) return real(delay, signal);
    state.waited += delay;
    return Promise.resolve();
  });
}
