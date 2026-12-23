import { placesUpTo } from "./stream-mask-window.js";
import { afterShown, type ShownText } from "./stream-shown-context.js";

/**
 * Where the text a project's detector masks may be cut (review 0.1.4, PR 1774). A cut is accepted only when it is proven on
 * the text at hand, the newest text already shown in front of it (`stream-shown-context.ts`): the two halves masked apart read
 * as the whole masked at once — the real, possibly slow, mask — and what was shown before still reads the same. A value that
 * has whitespace or a sentence end inside it (a card in groups, "Dr. Alice Smith") lies across the cut, the two reads
 * differ, and the cut is not made there. What only text still to come can tell is not proven here: the newest `holdback`
 * characters wait for it, and no cut is made after `openAt`, where a value of a known format may have begun.
 */

/** How many places of a text one look finds, latest first. */
export const CUT_PLACES = 13;

/**
 * Which of them it tries, the latest and then each twice as far back: every try costs two asks of the project's detector, beside the one
 * of the whole text, so a look asks it at most eleven times (review 0.1.4, M-1). A value over the latest places is passed by a far one.
 */
const TRIED: readonly number[] = [0, 1, 3, 7, 12];

const isSpace = (char: string): boolean => /\s/u.test(char);

/** What a look for a cut is bounded by. */
export interface CutLimits {
  /** Whether any whitespace will do, not only a sentence end. */
  readonly isLong: boolean;
  /** The newest characters that always wait. */
  readonly holdback: number;
  /** Where a value may begin that the text ends inside; no cut is made after it. */
  readonly openAt: number;
}

/** The signs that end a sentence or a part of one in a script that writes no space after them. */
const WIDE_ENDS = "。！？．｡、，";

/**
 * The places a cut may be made, latest first: after a sentence end (`[.!?]` and a whitespace, a line's end, a wide sign such as
 * `。`); once `isLong`, after any whitespace; and in a long text with neither (minified JSON) at any place, each step back twice the
 * last. Any of them is only a place to try: the cut is made where the proof holds. Scanned backwards from the newest place the limits
 * allow, it stops at `CUT_PLACES` found — never a regex over the whole buffer.
 */
export function cutCandidates(text: string, limits: CutLimits): number[] {
  const found: number[] = [];
  const latest = Math.min(text.length - limits.holdback, limits.openAt);
  for (let at = latest; at >= 1 && found.length < CUT_PLACES; at -= 1) {
    const before = text.charAt(at - 1);
    if (WIDE_ENDS.includes(before)) found.push(at);
    if (!isSpace(before)) continue;
    const isSentenceEnd = before === "\n" || ".!?".includes(text.charAt(at - 2));
    if (isSentenceEnd || limits.isLong) found.push(at);
  }
  return found.length === 0 && limits.isLong
    ? [...placesUpTo(text, latest)].slice(0, CUT_PLACES)
    : found;
}

/** A proven cut: its place, and the text before it as the proof masked it — what is shown, never a second answer of the mask. */
export interface ProvenCut {
  readonly at: number;
  readonly masked: string;
}

/** What a look at the text says when it proved no cut: whether the mask was asked at all. */
export enum NoCut {
  /** There is no place to cut at: nothing was asked. */
  NoPlace = "no-place",
  Unproven = "unproven",
}

/** The latest proven cut of `text`, or why there is none; a mask that fails rejects, and the caller fails closed. */
export async function provenCutOf(
  text: string,
  mask: (text: string) => Promise<string>,
  limits: CutLimits,
  shown: ShownText,
): Promise<ProvenCut | NoCut> {
  const candidates = cutCandidates(text, limits);
  if (candidates.length === 0) return NoCut.NoPlace;
  const whole = afterShown(await mask(shown.raw + text), shown);
  if (whole === undefined) return NoCut.Unproven;
  for (const at of TRIED.flatMap((place) => candidates[place] ?? [])) {
    const masked = afterShown(await mask(shown.raw + text.slice(0, at)), shown);
    if (masked !== undefined && masked + (await mask(text.slice(at))) === whole)
      return { at, masked };
  }
  return NoCut.Unproven;
}
