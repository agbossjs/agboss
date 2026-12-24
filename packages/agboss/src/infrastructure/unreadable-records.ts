import { StoreError } from "../core/error-families/store-errors.js";
import { observedFailureOf } from "../flow/observers/failure.js";

/** How many records one failure names: a bucket may refuse every file of a tenant, and the text goes to the log. */
const MOST_NAMED = 100;

/** The failures of looks that read nothing: every record they stand for was named by an earlier one. */
const untried = new WeakSet<Error>();

/** The records a failure stands for, whose text holds a count or the time of the next try beside them. */
const recordsOf = new WeakMap<Error, readonly string[]>();

/** What a failure is about, each the same at every look: its `kind` and code, with every record it names when it names any. */
export function subjectsOf(kind: string, failure: unknown): readonly string[] {
  const { code, name } = observedFailureOf(failure);
  const about = `${kind}: ${code ?? name}`;
  const one = failure instanceof StoreError.UnreadableRecord ? [failure.ids] : [];
  const records = failure instanceof Error ? (recordsOf.get(failure) ?? one) : [];
  return isUntried(failure) || records.length === 0
    ? [about]
    : records.map((record) => `${about}: ${record}`);
}

/** Whether a failure names nothing new: a look that tried none of the records it stands for (#1400). */
export const isUntried = (failure: unknown): boolean =>
  failure instanceof Error && untried.has(failure);

/** The failure of a look that left alone every record it could not read before: it fails all the same, as nothing is mended. */
export function untriedFailure(facts: {
  readonly record: string;
  readonly ids: string;
}): StoreError.UnreadableRecord {
  const failure = new StoreError.UnreadableRecord({ ...facts, fields: "(not read at this look)" });
  untried.add(failure);
  return failure;
}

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

  /** Fails when a record could not be read: with its own error, or one that names them all; `note` goes after the ids. */
  check(note = ""): void {
    const errors = [...this.#found.values()];
    const [first] = errors;
    if (first === undefined) return;
    if (errors.length === 1 && note === "") throw first;
    const ids = joined(errors.map((error) => error.ids));
    const failure = new StoreError.UnreadableRecord({
      record: joined(errors.map(({ record }) => record)),
      ids: note === "" ? ids : `${ids}; ${note}`,
      fields: joined(errors.map(({ fields }) => fields)),
      cause: errors.length === 1 ? first : new AggregateError(errors),
    });
    if (errors.every((error) => untried.has(error))) untried.add(failure);
    recordsOf.set(
      failure,
      errors.flatMap((error) => recordsOf.get(error) ?? [error.ids]),
    );
    throw failure;
  }
}
