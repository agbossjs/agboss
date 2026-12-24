import { quoteMemory, quotedValuesHidden, type HideOwn } from "../pii/known-records.js";
import type { OpenSpan } from "./app-trace.js";
import type { TraceMask } from "./types.js";

/**
 * The `sensitive` values at hand where a span is made (#1763): what its run was given and what the runs around it were. An
 * error or a note that quotes a card says `<card-number>` in a span, as in the history, though it does not name the field.
 */

/** What hides the values `held` has under the sensitive names of `masks`; `held` is read at the first use only. */
export function heldHidden(masks: readonly TraceMask[], held: unknown): HideOwn {
  let read: readonly HideOwn[] | undefined;
  return (value) => {
    read ??= masks.flatMap(({ rules }) => rules?.known(held) ?? []);
    return read.reduce<unknown>((shown, hide) => hide(shown), value);
  };
}

/** What hides the values a span's run was given, and those of the runs around it. */
export function knownIn(
  parent: OpenSpan | undefined,
  masks: readonly TraceMask[],
  held: unknown,
): HideOwn {
  const own = heldHidden(masks, held);
  return parent === undefined ? own : (value) => parent.known(own(value));
}

/** What errors that ended a span may quote: the spans around it were given none of its run's values. */
const quoted = quoteMemory();

/** Remembers that `error` ended a span whose run's values `known` hides. */
export const rememberEnded = quoted.remember;

/** What hides, in the texts of `error`, the values of every span it ended and of every execution it left. */
export function errorValuesHidden(error: unknown): HideOwn {
  const ofSpans = quoted.hidden(error);
  const ofExecutions = quotedValuesHidden(error);
  return (value) => ofExecutions(ofSpans(value));
}
