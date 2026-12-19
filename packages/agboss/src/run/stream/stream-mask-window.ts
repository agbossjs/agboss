/**
 * The rolling window of the execution stream's text mask (#1613, #1150): of a text a model is still saying, the part
 * that is settled — masked and never to change — and the part that waits for the words after it, because a value to
 * mask (an email, a card, a phone, a sensitive value) may be split across the tokens that carried it.
 */

/** How much of the newest text always waits: a value is shorter than this (the longest card or phone is a few dozen). */
export const LOOKAHEAD = 128;

/** The most text that waits for a place to cut at: past it a cut is made anywhere it is safe, however little whitespace there is. */
export const WINDOW_CAP = 16_384;

/** What a window gives: the masked text that is settled, and the raw text that is not. */
export interface Settled {
  readonly masked: string;
  readonly rest: string;
}

/**
 * Whether cutting `text` at `at` changes nothing the mask says: the two halves masked apart read as the whole masked
 * at once, so no value to mask lies across the cut.
 */
const isSafeCut = (text: string, at: number, mask: (text: string) => string): boolean =>
  mask(text.slice(0, at)) + mask(text.slice(at)) === mask(text);

/**
 * The longest settled prefix of `text` that ends after a whitespace and at least `LOOKAHEAD` before its end, where no
 * value to mask lies across the cut. With nothing settled the masked text is empty and everything waits. At the end of
 * the text (`isEnd`) all of it is settled.
 */
export function settledOf(text: string, mask: (text: string) => string, isEnd: boolean): Settled {
  if (isEnd) return { masked: mask(text), rest: "" };
  const limit = text.length - LOOKAHEAD;
  const isForced = text.length > WINDOW_CAP;
  // Stryker disable next-line EqualityOperator: a cut at 0 settles nothing, as no cut does
  for (let at = limit; at > 0; at -= 1) {
    const before = text.charAt(at - 1);
    // only after a whitespace, unless the window outgrew its cap: then any safe cut will do
    if (!isForced && !/\s/u.test(before)) continue;
    if (isSafeCut(text, at, mask)) return { masked: mask(text.slice(0, at)), rest: text.slice(at) };
  }
  return { masked: "", rest: text };
}
