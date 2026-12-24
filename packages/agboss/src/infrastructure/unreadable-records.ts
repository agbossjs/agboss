import { StoreError } from "../core/error-families/store-errors.js";

/** How many records one failure names: a bucket may refuse every file of a tenant, and the text goes to the log. */
const MOST_NAMED = 100;

/** What a failure to read a record comes to: the record that cannot be read, `"readable"` when it can be by now, `undefined` when it is of more than that record. */
export type RefusedRecord = StoreError.UnreadableRecord | "readable" | undefined;

/** The distinct texts of a fact the errors carry, as one text. */
function joined(texts: readonly (string | undefined)[]): string {
  const distinct = [...new Set(texts.filter((text) => text !== undefined && text !== ""))];
  const rest = distinct.length - MOST_NAMED;
  const named = distinct.slice(0, MOST_NAMED).join(", ");
  return rest > 0 ? `${named} and ${String(rest)} more` : named;
}

/**
 * The records an erasure could not read (#1400). One such record is somebody's to look at, and no retry reads it: the
 * erasure goes on past it, erases the rest, and fails at its end with every one named — never a success with a record
 * in it that may be the erased's.
 */
export class UnreadableRecords {
  readonly #found = new Map<string, StoreError.UnreadableRecord>();

  constructor(
    /** The record that a failure to read `key` stands for, when it is of that record alone; none given: no failure is. */
    private readonly recordOf?: (failure: unknown, key: string) => Promise<RefusedRecord>,
  ) {}

  get isEmpty(): boolean {
    return this.#found.size === 0;
  }

  /**
   * What `work` gives, as `value`, so that an empty answer is never taken for a record passed over; `undefined` when it
   * met a record that cannot be read, kept here. Any other failure is thrown, unless it is of the record `key` alone; when that
   * one can be read by now, the work is done once more (it reads and removes, so it may begin anew).
   */
  async past<T>(
    work: () => Promise<T>,
    key?: string,
    isAgain = false,
  ): Promise<{ readonly value: T } | undefined> {
    try {
      return { value: await work() };
    } catch (error) {
      const record =
        error instanceof StoreError.UnreadableRecord || key === undefined
          ? error
          : await this.recordOf?.(error, key);
      if (record === "readable" && !isAgain) return await this.past(work, key, true);
      if (!(record instanceof StoreError.UnreadableRecord)) throw error;
      this.#found.set(record.message, record);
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
