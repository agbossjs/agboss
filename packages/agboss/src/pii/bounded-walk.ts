import type { Clock } from "../infrastructure/clock.js";
import type { Milliseconds } from "../units/index.js";
import { detectorTimeoutOf, MASK_FAILED } from "./detector-timeout.js";
import { isCustomPolicy } from "./pii-policy.decorator.js";
import type { PiiPolicySet } from "./policy-set.js";
import { DetectionMode } from "./runtime-policy.js";

/** A walk's whole budget, in detector timeouts: a record of many strings under a slow detector is bounded, never open-ended. */
export const WALK_BUDGET_TIMEOUTS = 24;

/** The longest a walk works without giving the event loop a turn, in milliseconds: a lease's heartbeat waits no longer for it. */
const TURN_EVERY = 20;

const turnOfTheLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** The bounds of one walk held against the clock: a detector that answers at once never lets a timer fire. */
class WalkTime {
  #startedAt: number | undefined;
  #turnedAt: number | undefined;

  constructor(
    private readonly clock: Clock,
    private readonly delay: Milliseconds,
  ) {}

  /** The time a string is asked at, after the event loop had its turn when it was due; `undefined` once the budget is spent. */
  async next(): Promise<number | undefined> {
    const now = this.clock.monotonicNow();
    this.#startedAt ??= now;
    this.#turnedAt ??= now;
    if (now - this.#startedAt >= this.delay * WALK_BUDGET_TIMEOUTS) return undefined;
    if (now - this.#turnedAt < TURN_EVERY) return now;
    await turnOfTheLoop();
    this.#turnedAt = this.clock.monotonicNow();
    return this.#turnedAt;
  }

  /** Whether the answer of a string asked at `askedAt` came past its deadline. */
  isLate(askedAt: number): boolean {
    return this.clock.monotonicNow() - askedAt > this.delay;
  }
}

/** The text mask of one walk, how many strings it gave up on, and the release of its timer. */
export interface BoundedWalk {
  readonly mask: (item: string) => Promise<string>;
  readonly failed: () => number;
  readonly end: () => void;
}

/**
 * The text mask of one walk over a value (#1685): each string has its own deadline, so a detector that is merely slow
 * (an HTTP call of 20 ms) masks a record of thousands of strings. Once a string passes its deadline, or a detector
 * throws, the detector is taken as stuck: every string still to mask is `MASK_FAILED` at once — the shape of the value
 * stays, no raw text is shown, and a stuck detector costs one deadline, not one per string. The walk has a total budget too
 * (`WALK_BUDGET_TIMEOUTS` timeouts, started with its first bounded string): when it ends, the same happens. What a detector
 * answers later is swallowed. `failed()` counts the strings given up on, for the caller to tell out of band.
 *
 * Both bounds are held against the clock too, between two strings, and the event loop gets a turn every `TURN_EVERY`
 * milliseconds of work (`WalkTime`). A single call that blocks (a slow regex) cannot be interrupted: it holds the event loop
 * until it returns, and only then is it taken as stuck.
 */
export function boundedWalk(set: PiiPolicySet, clock: Clock): BoundedWalk {
  let count = 0;
  let isStuck = false;
  const giveUp = (): string => {
    isStuck = true;
    count += 1;
    return MASK_FAILED;
  };
  // only a project's detector may be slow: formats answer at once
  const isBounded = set.policies.some((policy) => isCustomPolicy(policy.meta));
  const delay = detectorTimeoutOf(set);
  const time = new WalkTime(clock, delay);
  const masked = (item: string): Promise<string> =>
    set.mask(item, {}, DetectionMode.WithoutModel).then((found) => found.masked.text, giveUp);
  /** Gives up when `wait` passes, unless `timer` was released before. */
  const expiry = (wait: number, timer: AbortController): Promise<string> =>
    clock
      .sleep(wait as Milliseconds, timer.signal)
      .then(() => (timer.signal.aborted ? "" : giveUp()));
  const walkTimer = new AbortController();
  let budget: Promise<string> | undefined;
  const bounded = async (item: string): Promise<string> => {
    const askedAt = await time.next();
    if (askedAt === undefined) return giveUp();
    budget ??= expiry(delay * WALK_BUDGET_TIMEOUTS, walkTimer);
    const timer = new AbortController();
    try {
      const found = await Promise.race([masked(item), expiry(delay, timer), budget]);
      // an answer that held the event loop past its deadline comes before the timer that would have told it
      return !isStuck && time.isLate(askedAt) ? giveUp() : found;
    } finally {
      timer.abort();
    }
  };
  return {
    mask: (item) => {
      if (item === "") return Promise.resolve(item);
      if (isStuck) return Promise.resolve(giveUp());
      return isBounded ? bounded(item) : masked(item);
    },
    failed: () => count,
    end: () => {
      walkTimer.abort();
    },
  };
}
