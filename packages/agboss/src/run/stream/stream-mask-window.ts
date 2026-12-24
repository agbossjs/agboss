/**
 * The rolling window of the execution stream's text mask (#1613, #1150): of a text a model is still saying, the part
 * that is settled — masked and never to change — and the part that waits for the words after it, because a value to
 * mask (an email, a card, a phone, a sensitive value) may be split across the tokens that carried it.
 */

/**
 * How much of the newest text always waits: a value of a bounded format is shorter than this (the longest card or phone is a
 * few dozen). A value with no bound that is told only by its end (a private key) waits by its beginning: `openAt`.
 */
export const LOOKAHEAD = 128;

/** The most text that waits for a place to cut at: past it a cut is made anywhere it is safe, and with none the text fails. */
export const WINDOW_CAP = 16_384;

/**
 * The most text kept for a project's detector that is asked slower than the model speaks: a bound on memory alone, far past
 * any answer; what is kept is still looked at a window at a time.
 */
export const BACKLOG_CAP = 64 * WINDOW_CAP;

/** What a window gives: the masked text that is settled, and the raw text that is not. */
export interface Settled {
  readonly masked: string;
  readonly rest: string;
}

/**
 * Places after a whitespace up to `limit`, latest first, each looked for twice as far back as the last: every place costs two masks
 * of the text, and a value may have hundreds of whitespaces in it (`"password"   :   "…"`).
 */
function* spacesUpTo(text: string, limit: number): Generator<number> {
  let last = Infinity;
  for (let back = 0; back < limit; back = back === 0 ? 1 : 2 * back) {
    let at = Math.min(limit - back, last - 1);
    while (at >= 1 && !/\s/u.test(text.charAt(at - 1))) at -= 1;
    if (at < 1) return;
    last = at;
    yield at;
  }
}

/** `at`, or the place before it when it stands inside a character of two units (an emoji). */
const wholeAt = (text: string, at: number): number =>
  /[\uDC00-\uDFFF]/.test(text.charAt(at)) && /[\uD800-\uDBFF]/.test(text.charAt(at - 1))
    ? at - 1
    : at;

/** Any place up to `limit`, latest first, each step back twice the last: past the longest value in a few tries. */
export function* placesUpTo(text: string, limit: number): Generator<number> {
  for (let back = 0; back < limit; back = back === 0 ? 1 : 2 * back) {
    const at = wholeAt(text, limit - back);
    if (at >= 1) yield at;
  }
}

/**
 * A settled prefix of `text`, the longest of a few, that ends after a whitespace and at least `LOOKAHEAD` before its end, not after
 * `openAt` (where a value may begin that is not told yet), where no value to mask lies across the cut: the two halves masked
 * apart read as the whole masked at once. Past the window's cap any place will do. With nothing settled the masked text is
 * empty and everything waits. At the end of the text (`isEnd`) all of it is settled.
 */
export function settledOf(
  text: string,
  mask: (text: string) => string,
  isEnd: boolean,
  openAt: number = text.length,
): Settled {
  if (isEnd) return { masked: mask(text), rest: "" };
  const limit = Math.min(text.length - LOOKAHEAD, openAt);
  let whole: string | undefined;
  const settledAt = (at: number): Settled | undefined => {
    whole ??= mask(text);
    const masked = mask(text.slice(0, at));
    const rest = text.slice(at);
    return masked + mask(rest) === whole ? { masked, rest } : undefined;
  };
  for (const at of spacesUpTo(text, limit)) {
    const settled = settledAt(at);
    if (settled !== undefined) return settled;
  }
  if (text.length > WINDOW_CAP)
    for (const at of placesUpTo(text, limit)) {
      const settled = settledAt(at);
      if (settled !== undefined) return settled;
    }
  return { masked: "", rest: text };
}
