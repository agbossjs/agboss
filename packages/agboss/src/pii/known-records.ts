import type { ErrorRecord } from "../core/error-record.js";
import { storedFieldMask } from "./final-output-mask.js";
import { hiddenOr, NOT_HIDDEN } from "./hidden-on-failure.js";
import { knownValuesOf, type HideKnown } from "./known-values.js";
import type { PiiRuntime } from "./runtime.js";
import { recordNamesOf, type RecordNamesDeps } from "./sensitive-names.js";

/**
 * The texts of an execution's records without the `sensitive` values the execution holds (#1763): the values are read from its
 * state where a record is made, so a failure that quotes a card says `<card-number>` though it does not name the field.
 */

/** Hides the known values of one execution in a value of its records. */
export type HideOwn = (value: unknown) => unknown;

/** What hides the values `held` — an execution's own state and calls — has under the sensitive names of `deps`' workflow. */
export function ownValuesHidden(
  deps: RecordNamesDeps & { readonly pii?: PiiRuntime | undefined },
  held: unknown,
): HideOwn {
  const hide = hiddenOr<HideKnown>(
    () => knownValuesOf(recordNamesOf(deps), held),
    () => () => NOT_HIDDEN,
  );
  const mask = storedFieldMask(deps.pii);
  return (value) =>
    hiddenOr(
      () => hide(mask, value),
      () => NOT_HIDDEN,
    );
}

/** An error's details through `hide`; none when they could not be hidden: a record keeps an object there. */
const shownDetailsOf = (
  details: ErrorRecord["details"],
  hide: HideOwn,
): Pick<ErrorRecord, "details"> => {
  const shown = details === undefined ? undefined : hide(details);
  return typeof shown === "object" ? { details: shown as NonNullable<ErrorRecord["details"]> } : {};
};

/** An error's record with its text and its details, and its causes', through `hide`; its class and code stay. */
export const shownErrorOf = ({ details, ...error }: ErrorRecord, hide: HideOwn): ErrorRecord => ({
  ...error,
  message: String(hide(error.message)),
  ...shownDetailsOf(details, hide),
  ...(error.cause === undefined ? {} : { cause: shownErrorOf(error.cause, hide) }),
});

/** The fields of a record's entry that hold data of the run. */
const DATA = ["value", "input", "output", "query", "results"] as const;

/** Entries of a record — values, calls, steps — with their data and their errors' texts through `hide`. */
export const shownEntriesOf = <T extends object>(entries: readonly T[], hide: HideOwn): T[] =>
  entries.map((entry) => {
    const { error } = entry as { readonly error?: ErrorRecord };
    const data = DATA.filter((key) => key in entry).map((key) => [
      key,
      hide((entry as Readonly<Record<string, unknown>>)[key]),
    ]);
    return {
      ...entry,
      ...(Object.fromEntries(data) as Partial<T>),
      ...(error === undefined ? {} : { error: shownErrorOf(error, hide) }),
    };
  });

/** What an error may quote, by the error: the executions that threw it on, in this process. */
const quotedBy = new WeakMap<object, HideOwn>();

/** Remembers that `error` left an execution whose values `hide` hides: a parent has none of them. */
export function rememberQuoted(error: unknown, hide: HideOwn): void {
  if (typeof error !== "object" || error === null) return;
  const before = quotedBy.get(error);
  quotedBy.set(error, before === undefined ? hide : (value) => hide(before(value)));
}

/** What hides the values of every execution `error`, a cause of it or an error it gathers has left. */
export function quotedValuesHidden(error: unknown): HideOwn {
  const found: HideOwn[] = [];
  const seen = new Set<unknown>();
  const left: unknown[] = [error];
  while (left.length > 0) {
    const at = left.pop();
    if (typeof at !== "object" || at === null || seen.has(at)) continue;
    seen.add(at);
    const hide = quotedBy.get(at);
    if (hide !== undefined) found.push(hide);
    if ("cause" in at) left.push(at.cause);
    if ("errors" in at && Array.isArray(at.errors)) left.push(...(at.errors as unknown[]));
  }
  return (value) => found.reduce<unknown>((shown, hide) => hide(shown), value);
}
