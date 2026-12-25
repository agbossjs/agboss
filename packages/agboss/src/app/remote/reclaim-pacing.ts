import { seconds, type Milliseconds } from "../../units/index.js";
import type { Clock } from "../../infrastructure/clock.js";

/** The first wait between two reclaims of one child, and the longest. */
const FIRST_WAIT: Milliseconds = seconds(1);
const LONGEST_WAIT: Milliseconds = seconds(60);

interface Paced {
  /** No reclaim before it. */
  readonly until: number;
  readonly wait: Milliseconds;
}

/**
 * The pace at which one worker takes up the same child again (#1859). A child given back again and again — its tree's marks
 * cannot be read, its process ends as soon as it starts — is offered by its waiting parent each time, so each reclaim soon
 * after the last one doubles the wait before the next. A child taken up later than that starts anew: the first reclaim after
 * a crash or an unpause waits for nothing.
 */
export class ReclaimPacing {
  readonly #paced = new Map<string, Paced>();

  constructor(private readonly clock: Pick<Clock, "now">) {}

  /** Whether the child `key` waits before it is taken up again. */
  isWaiting(key: string): boolean {
    const paced = this.#paced.get(key);
    return paced !== undefined && this.clock.now().getTime() < paced.until;
  }

  /** The tree of the child `key` went on, or its parent waits anew: it is taken up at once. */
  forget(key: string): void {
    this.#paced.delete(key);
  }

  /** The child `key` is taken up now: how long the next time waits. */
  reclaimed(key: string): void {
    const now = this.clock.now().getTime();
    for (const [each, { until, wait }] of this.#paced)
      if (now >= until + wait) this.#paced.delete(each);
    const before = this.#paced.get(key);
    const wait =
      before === undefined ? FIRST_WAIT : (Math.min(before.wait * 2, LONGEST_WAIT) as Milliseconds);
    this.#paced.set(key, { until: now + wait, wait });
  }
}
