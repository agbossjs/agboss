import { MASK_FAILED } from "../pii/detector-timeout.js";

/**
 * How a value is read for an observer (review 0.1.4): it may be anything a project holds — entities linked to each other, a getter that
 * throws or makes a new object at every read. Each step that reads one object goes through a `Reading`: an object is read once and its
 * copy shown wherever it is met again, one inside itself is `[Circular]`, one that throws is `MASK_FAILED`, never its own error, and past
 * the objects one value may have every other one is `MASK_FAILED`.
 */

export const CIRCULAR = "[Circular]";
export const TOO_DEEP = "[too deep]";

/** The deepest an object is read: past it nothing is shown. */
const MAX_DEPTH = 64;

/** The most objects a step reads of one value: far past any event or record, and few enough to stay within a fraction of a second. */
export const MAX_OBJECTS = 100_000;

/** One step's reading of one value: the objects it is inside of, and the copies it finished. */
export class Reading {
  readonly #open = new Set<object>();
  readonly #copies = new Map<object, unknown>();

  #left = MAX_OBJECTS;

  /** What stands for `value` without reading it: its copy, or why it is not read; none when it is to be read now. */
  #before(value: object): { readonly shown: unknown } | undefined {
    if (this.#open.has(value)) return { shown: CIRCULAR };
    if (this.#copies.has(value)) return { shown: this.#copies.get(value) };
    if (this.#open.size > MAX_DEPTH) return { shown: TOO_DEEP };
    this.#left -= 1;
    return this.#left < 0 ? { shown: MASK_FAILED } : undefined;
  }

  /** The copy of `value` that `read` makes. */
  of(value: object, read: () => unknown): unknown {
    const before = this.#before(value);
    if (before !== undefined) return before.shown;
    this.#open.add(value);
    let copy: unknown = MASK_FAILED;
    try {
      copy = read();
    } catch {
      // what it threw may hold the value: the copy says only that it could not be read
    }
    return this.#finished(value, copy);
  }

  /** `of` for a walk that gives out the texts it meets. */
  *walk<TText, TBack>(
    value: object,
    read: () => Generator<TText, unknown, TBack>,
  ): Generator<TText, unknown, TBack> {
    const before = this.#before(value);
    if (before !== undefined) return before.shown;
    this.#open.add(value);
    let copy: unknown = MASK_FAILED;
    try {
      copy = yield* read();
    } catch {
      // as in `of`
    }
    return this.#finished(value, copy);
  }

  #finished(value: object, copy: unknown): unknown {
    this.#open.delete(value);
    this.#copies.set(value, copy);
    return copy;
  }
}

/** The readings of one value: one of each step that reads it, so a step that stopped leaves the next one what it did read. */
export interface ObserverReading {
  readonly summary: Reading;
  readonly shapes: Reading;
  readonly files: Reading;
  readonly texts: Reading;
}

export const observerReading = (): ObserverReading => ({
  summary: new Reading(),
  shapes: new Reading(),
  files: new Reading(),
  texts: new Reading(),
});
