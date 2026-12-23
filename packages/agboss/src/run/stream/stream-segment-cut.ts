import { LOOKAHEAD } from "./stream-mask-window.js";

/**
 * Where the text a project's detector masks may be cut (review 0.1.4, PR 1774). A cut is accepted only when it is proven:
 * over the whole buffered text (bounded by the window's cap, the rule `isSafeCut` of the format window uses), the two
 * halves masked apart read as the whole masked at once — the real, possibly slow, mask. What a value still needs of text that
 * has not arrived cannot be proven here: the newest `LOOKAHEAD` characters wait, and nothing more is claimed. A value that has whitespace or
 * a sentence end inside it (a card in groups, "Dr. Alice Smith") lies across the cut, the two reads differ, and the cut is
 * not made there. Nothing here knows a detector or a value's length.
 */

/** How many cuts one look tries, latest first: each costs two asks of the mask, beside the one of the whole text. */
export const CUT_TRIES = 16;

const isSpace = (char: string): boolean => /\s/u.test(char);

/**
 * The places a cut may be made, latest first: after a sentence end (`[.!?]` and a whitespace, or a line's end); and, once
 * `isLong`, after any whitespace. Never inside a run without whitespace: such a run is not cut at all. Scanned backwards from
 * the newest place that leaves `holdback` characters, it stops at `CUT_TRIES` found — never a regex over the whole buffer.
 */
export function cutCandidates(text: string, isLong: boolean, holdback: number): number[] {
  const found: number[] = [];
  for (let at = text.length - holdback; at >= 1 && found.length < CUT_TRIES; at -= 1) {
    const before = text.charAt(at - 1);
    if (!isSpace(before)) continue;
    const isSentenceEnd = before === "\n" || ".!?".includes(text.charAt(at - 2));
    if (isSentenceEnd || isLong) found.push(at);
  }
  return found;
}

/** Whether cutting `text` at `at` changes nothing the mask says of the whole buffered text; `whole` is `mask(text)`. */
export async function isProvenCut(
  text: string,
  at: number,
  mask: (text: string) => Promise<string>,
  whole: string,
): Promise<boolean> {
  const apart = (await mask(text.slice(0, at))) + (await mask(text.slice(at)));
  return apart === whole;
}

/** The latest proven cut of `text`, or `undefined`; a mask that fails rejects, and the caller fails closed. */
export async function provenCutOf(
  text: string,
  mask: (text: string) => Promise<string>,
  limits: { readonly isLong: boolean; readonly holdback: number },
): Promise<number | undefined> {
  const candidates = cutCandidates(text, limits.isLong, limits.holdback);
  if (candidates.length === 0) return undefined;
  const whole = await mask(text);
  for (const at of candidates) if (await isProvenCut(text, at, mask, whole)) return at;
  return undefined;
}
