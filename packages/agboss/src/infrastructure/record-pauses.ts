import { minutes, type Milliseconds } from "../units/index.js";
import type { Clock } from "./clock.js";
import { UnreadableRecords, untriedFailure } from "./unreadable-records.js";

/** How long what failed is left alone at first. */
export const FIRST_RETRY_PAUSE: Milliseconds = minutes(5);

/** What an instance failed at: when it tries again, and how long it leaves it alone until then. */
export interface LeftAlone {
  readonly until: number;
  readonly pause: Milliseconds;
}

/**
 * How long something that waits for an operator is left alone after one more failure (#1400): twice as long each time, up
 * to `longest`. No retry reads a record that cannot be read, so asking often only costs requests.
 */
export const grownPause = (before: LeftAlone | undefined, longest: Milliseconds): Milliseconds =>
  Math.min(before === undefined ? FIRST_RETRY_PAUSE : before.pause * 2, longest) as Milliseconds;

/** How many entries an instance remembers: past it, one more is tried at every look, as if there were no pauses. */
const MOST_LEFT = 10_000;

/**
 * The entries a sweep could not work off since a record cannot be read, each left alone for a growing while (#1400). Kept
 * by the instance, not in a store: after a restart each is tried once more.
 */
export class RecordPauses {
  readonly #left = new Map<string, LeftAlone>();

  constructor(
    private readonly clock: Pick<Clock, "now">,
    /** What the entries stand for, in the failure of a look. */
    private readonly record: string,
    private readonly most = MOST_LEFT,
  ) {}

  /** One look over the entries; with no `longest`, it tries every one. */
  look(longest: Milliseconds | undefined): PausedLook {
    return new PausedLook(this.#left, longest, {
      now: () => this.clock.now().getTime(),
      record: this.record,
      most: this.most,
    });
  }
}

/** One look of a sweep: past the entries it cannot work off, and past those that are left alone without a request. */
export class PausedLook {
  readonly #unreadable = new UnreadableRecords();
  /** The remembered entries this look met; the others are gone from the index. */
  readonly #met = new Set<string>();
  #untried = 0;
  #nextTry = Number.POSITIVE_INFINITY;

  constructor(
    private readonly left: Map<string, LeftAlone>,
    private readonly longest: Milliseconds | undefined,
    private readonly parts: {
      readonly now: () => number;
      readonly record: string;
      readonly most: number;
    },
  ) {}

  /** What `work` gives for `entry`; `undefined` when it met a record that cannot be read, or the entry is left alone. */
  async past<T>(entry: string, work: () => Promise<T>): Promise<{ readonly value: T } | undefined> {
    const before = this.longest === undefined ? undefined : this.left.get(entry);
    if (before !== undefined) this.#met.add(entry);
    if (before !== undefined && this.parts.now() < before.until) {
      this.#untried += 1;
      this.#nextTry = Math.min(this.#nextTry, before.until);
      return undefined;
    }
    const done = await this.#unreadable.past(work);
    if (done === undefined) this.#leave(entry, before);
    else this.left.delete(entry);
    return done;
  }

  #leave(entry: string, before: LeftAlone | undefined): void {
    if (this.longest === undefined) return;
    if (before === undefined && this.left.size >= this.parts.most) return;
    const pause = grownPause(before, this.longest);
    const until = this.parts.now() + pause;
    this.left.set(entry, { until, pause });
    this.#met.add(entry);
    this.#nextTry = Math.min(this.#nextTry, until);
  }

  /**
   * The end of a look that read the whole index: an entry that is there no more is forgotten, and the look fails while one
   * could not be worked off — with the records it met now named, or, when it tried none, with how many wait.
   */
  end(): void {
    for (const entry of [...this.left.keys()]) if (!this.#met.has(entry)) this.left.delete(entry);
    const { record } = this.parts;
    const next = Number.isFinite(this.#nextTry)
      ? `the next try after ${new Date(this.#nextTry).toISOString()}`
      : "";
    const waiting = this.#untried === 0 ? "" : `${String(this.#untried)} met before and left alone`;
    const note = [waiting, next].filter((text) => text !== "").join(", ");
    this.#unreadable.check(note);
    if (this.#untried > 0) throw untriedFailure({ record, ids: note });
  }
}
