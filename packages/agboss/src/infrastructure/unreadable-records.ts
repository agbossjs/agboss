import { StoreError } from "../core/error-families/store-errors.js";

/** The distinct texts of a fact the errors carry, as one text. */
const joined = (texts: readonly (string | undefined)[]): string =>
  [...new Set(texts.filter((text) => text !== undefined && text !== ""))].join(", ");

/**
 * The records an erasure could not read (#1400). One such record is somebody's to look at, and no retry reads it: the
 * erasure goes on past it, erases the rest, and fails at its end with every one named — never a success with a record
 * in it that may be the erased's.
 */
export class UnreadableRecords {
  readonly #found = new Map<string, StoreError.UnreadableRecord>();

  get isEmpty(): boolean {
    return this.#found.size === 0;
  }

  /**
   * What `work` gives, as `value`, so that an empty answer is never taken for a record passed over; `undefined` when it
   * met a record that cannot be read, kept here. Any other failure is thrown.
   */
  async past<T>(work: () => Promise<T>): Promise<{ readonly value: T } | undefined> {
    try {
      return { value: await work() };
    } catch (error) {
      if (!(error instanceof StoreError.UnreadableRecord)) throw error;
      this.#found.set(error.message, error);
      return undefined;
    }
  }

  /** What another look could not read, kept with these. */
  addAll(others: UnreadableRecords): void {
    for (const [message, error] of others.#found) this.#found.set(message, error);
  }

  /** Fails when a record could not be read: with its own error, or one that names them all. */
  check(): void {
    const errors = [...this.#found.values()];
    const [first] = errors;
    if (first === undefined) return;
    if (errors.length === 1) throw first;
    throw new StoreError.UnreadableRecord({
      record: joined(errors.map(({ record }) => record)),
      ids: joined(errors.map(({ ids }) => ids)),
      fields: joined(errors.map(({ fields }) => fields)),
      cause: new AggregateError(errors),
    });
  }
}
