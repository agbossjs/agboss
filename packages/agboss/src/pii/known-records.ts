import { errorCausesOf, walkErrors } from "../core/error-causes.js";
import { errorRecordOf, MAX_ERROR_CAUSES, type ErrorRecord } from "../core/error-record.js";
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
    // Stryker disable next-line ArrowFunction: inner hiddenOr catches TypeError from calling undefined and returns NOT_HIDDEN
    () =>
      // Stryker disable next-line ArrowFunction: inner hiddenOr catches TypeError and returns NOT_HIDDEN
      () =>
        NOT_HIDDEN,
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

/** An error's record with its name, its text and its details, and its causes', through `hide`; its class's code stays. */
export function shownErrorOf(error: ErrorRecord, hide: HideOwn): ErrorRecord {
  const chain = [
    ...errorCausesOf(error, { anyObject: true, limit: MAX_ERROR_CAUSES + 1 }),
  ] as ErrorRecord[];
  return (
    chain.reduceRight<ErrorRecord | undefined>((cause, current) => {
      const { details, ...rest } = current;
      const copy: { cause?: ErrorRecord } & Omit<ErrorRecord, "cause"> = {
        ...rest,
        // an error may be given a name at run time, as it is given its text
        name: String(hide(rest.name)),
        message: String(hide(rest.message)),
        ...shownDetailsOf(details, hide),
      };
      delete copy.cause;
      return cause === undefined ? copy : { ...copy, cause };
    }, undefined) ?? error
  );
}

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

/** What errors may quote, by the error: what hides the values of every place one has left. */
export interface QuoteMemory {
  /** Remembers that `error` left a place whose values `hide` hides: whoever gets it has none of them. */
  readonly remember: (error: unknown, hide: HideOwn) => void;
  /** What hides the values of every place `error`, a cause of it or an error it gathers has left. */
  readonly hidden: (error: unknown) => HideOwn;
}

/** An error, its causes and the errors it gathers, each once, plus whether hiding must fail closed. */
function errorsIn(error: unknown): {
  readonly errors: readonly object[];
  readonly failClosed: boolean;
} {
  const walk = walkErrors(error, {
    includeErrors: true,
    anyObject: true,
    includeNonErrors: false,
  });
  return {
    errors: walk.entries as object[],
    failClosed: !walk.complete || walk.threw,
  };
}

/** What of an error is not looked at with its other fields: its causes are by themselves, its stack repeats its text. */
const NOT_ITS_DATA = new Set(["stack", "cause", "errors"]);

/** The fields an error's record is made of, read as the record reads them: a class may give them by a getter. */
const TOLD = ["name", "message", "details"] as const;

/** Whether a value an error holds may be, or hold, one that `hide` hides. */
function mayHold(value: unknown, hide: HideOwn): boolean {
  if (typeof value === "object" || typeof value === "function") return value !== null;
  return hide(value) !== value;
}

/** Whether `error`, a cause of it or an error it gathers holds anything `hide` hides: only then can someone quote it. */
const mayQuote = (error: unknown, hide: HideOwn): boolean => {
  const { errors: visited, failClosed } = errorsIn(error);
  if (failClosed) return true;
  return visited.some((at) => {
    const cause: unknown = Reflect.get(at, "cause");
    const errors: unknown = Reflect.get(at, "errors");
    const own = Object.entries(Object.getOwnPropertyDescriptors(at)).filter(
      ([key]) => !NOT_ITS_DATA.has(key),
    );
    // an object among them is an entry of `errorsIn` itself; a text is looked at here
    const thrown = [cause, ...(Array.isArray(errors) ? (errors as unknown[]) : [errors])];
    return (
      TOLD.some((field) => mayHold(Reflect.get(at, field), hide)) ||
      thrown.some((each) => typeof each !== "object" && mayHold(each, hide)) ||
      own.some(([, held]) => held.get !== undefined || mayHold(held.value, hide))
    );
  });
};

/**
 * How many places are remembered of one error, the last ones: an error object the code throws again and again must not
 * keep the values of every execution it ever left.
 */
const MOST_PLACES = 64;

export function quoteMemory(): QuoteMemory {
  const quotedBy = new WeakMap<object, readonly HideOwn[]>();
  return {
    remember: (error, hide) => {
      // Stryker disable next-line LogicalOperator: equivalent — walkErrors skips non-objects and returns failClosed=false, so mayQuote returns false with no side effects
      if (typeof error !== "object" || error === null) return;
      const isNeeded = hiddenOr(
        () => mayQuote(error, hide),
        () => true,
      );
      if (isNeeded) quotedBy.set(error, [...(quotedBy.get(error) ?? []), hide].slice(-MOST_PLACES));
    },
    hidden: (error) => {
      const { errors: visited, failClosed } = errorsIn(error);
      if (failClosed) return () => NOT_HIDDEN;
      const found = visited.flatMap((at) => quotedBy.get(at) ?? []);
      return (value) => found.reduce<unknown>((shown, hide) => hide(shown), value);
    },
  };
}

/** What errors that left an execution of this process may quote: a parent holds none of its child's values. */
export const { remember: rememberQuoted, hidden: quotedValuesHidden } = quoteMemory();

/** The record of an error in an execution it came to from another: without the values it holds of the other's. */
export const quotedErrorRecordOf = (error: unknown): ErrorRecord =>
  shownErrorOf(errorRecordOf(error), quotedValuesHidden(error));
