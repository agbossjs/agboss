import { SystemClock } from "../infrastructure/clock.js";
import { seconds } from "../units/index.js";
import { TestFailure } from "./errors.js";
import type { VirtualClock } from "./clock.js";

/**
 * How the simulator waits for what the framework does off the call that caused it (#1622): a notice
 * is delivered in the pause's execution frame, a reminder and an expiry by the sweeps of the clock.
 */

/** No time: `advance` of it lets the work in flight finish. */
const NO_TIME = seconds(0);
/** One virtual second: the sweeps' tick. */
const TICK = seconds(1);
/** How many ticks past an instant the sweeps are given before the wait fails. */
const MAX_TICKS = 120;
/** The real time a notice delivery is waited for, at most (ms). */
const NOTICE_TIMEOUT = seconds(4);

const REAL_TIME = new SystemClock();

const nextTurn = (): Promise<void> =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

export class SimulatorWaits {
  constructor(private readonly clock: VirtualClock) {}

  /** Lets the tracked work of the clock finish. */
  async settle(): Promise<void> {
    await this.clock.advance(NO_TIME);
  }

  /** Moves the clock to `instant` (never back). */
  async advanceTo(instant: Date): Promise<void> {
    const wait = instant.getTime() - this.clock.now().getTime();
    await this.clock.advance(wait > 0 ? seconds(wait / 1000) : NO_TIME);
  }

  /** Virtual ticks of the sweeps until `isMet`; fails after `MAX_TICKS`. */
  async ticksUntil(isMet: () => boolean, what: string): Promise<void> {
    for (let tick = 0; tick < MAX_TICKS && !isMet(); tick += 1) {
      await this.clock.advance(tick === 0 ? NO_TIME : TICK);
      await nextTurn();
    }
    if (!isMet())
      throw new TestFailure({
        code: "test.simulated-notice-timeout",
        message: `${what} did not happen within ${String(MAX_TICKS)} virtual seconds past its instant`,
      });
  }

  /** Waits (real time, bounded) until `isMet`: a notice delivery runs in the pause's frame. */
  async until(isMet: () => boolean, what: string): Promise<void> {
    const abort = new AbortController();
    const timer = { isLate: false };
    void REAL_TIME.sleep(NOTICE_TIMEOUT, abort.signal).then(() => {
      timer.isLate = true;
    });
    try {
      await this.settle();
      while (!isMet()) {
        if (timer.isLate)
          throw new TestFailure({
            code: "test.simulated-notice-timeout",
            message: `${what} within ${String(NOTICE_TIMEOUT)} ms of real time`,
          });
        await nextTurn();
      }
    } finally {
      abort.abort();
    }
  }
}
