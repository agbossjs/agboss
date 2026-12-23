import { LOOKAHEAD } from "./stream-mask-window.js";

/**
 * Where the text a project's detector masks may be cut (review 0.1.4, PR 1774). A cut is accepted only when it is proven:
 * over the text just before it and the text just after it (`LOOKAHEAD` each, the same bound the format window keeps), the
 * two halves masked apart read as the whole masked at once — the real, possibly slow, mask. A value that has whitespace or
 * a sentence end inside it (a card in groups, "Dr. Alice Smith") lies across the cut, the two reads differ, and the cut is
 * not made there. Nothing here knows a detector or a value's length.
 */

/** How many cuts one look tries, latest first: each costs three asks of the mask. */
export const CUT_TRIES = 16;

/** The ends of the sentences (or lines) of `text`: where a project's detector is first asked about the text before. */
const SENTENCE_END = /[.!?]\s|\n/gu;

/** The places a cut may be made, latest first: after a sentence end; else after a whitespace once `isLong`; else anywhere once `isForced`. */
export function cutCandidates(text: string, isLong: boolean, isForced: boolean): number[] {
  const last = text.length - LOOKAHEAD;
  const sentences = [...text.matchAll(SENTENCE_END)]
    .map((match) => match.index + match[0].length)
    .filter((at) => at <= last);
  const found = new Set(sentences);
  if (isLong || isForced)
    for (let at = last; at >= 1; at -= 1)
      if (isForced || /\s/u.test(text.charAt(at - 1))) found.add(at);
  return [...found].sort((first, second) => second - first).slice(0, CUT_TRIES);
}

/** Whether cutting `text` at `at` changes nothing the mask says over the text on both sides of the cut. */
export async function isProvenCut(
  text: string,
  at: number,
  mask: (text: string) => Promise<string>,
): Promise<boolean> {
  const left = text.slice(Math.max(0, at - LOOKAHEAD), at);
  const right = text.slice(at, at + LOOKAHEAD);
  const apart = (await mask(left)) + (await mask(right));
  return apart === (await mask(left + right));
}

/** The latest proven cut of `text`, or `undefined`; a mask that fails rejects, and the caller fails closed. */
export async function provenCutOf(
  text: string,
  mask: (text: string) => Promise<string>,
  limits: { readonly isLong: boolean; readonly isForced: boolean },
): Promise<number | undefined> {
  for (const at of cutCandidates(text, limits.isLong, limits.isForced))
    if (await isProvenCut(text, at, mask)) return at;
  return undefined;
}
