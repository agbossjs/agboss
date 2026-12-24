import { PiiKind } from "../kinds.js";
import { hasCodedSign, placeOf, readingsOf, type WrittenPlace } from "../written-text.js";
import { FORMAT_DETECTORS, type FormatDetector } from "./formats.js";
import { QUOTED_PASSWORD } from "./quoted-password.js";

/** A range a detector found: `[start, end)` of the text, and its kind. */
export interface FoundRange extends WrittenPlace {
  readonly kind: PiiKind;
  /** The detector's place in `FORMAT_DETECTORS`: the more specific wins a tie. */
  readonly rank: number;
}

/** The range of a match: its `value` group when the pattern has one, else the whole match. */
function rangeOf(match: RegExpExecArray): readonly [number, number] | undefined {
  const value = match.indices?.groups?.value;
  if (value !== undefined) return value;
  return match.indices?.[0];
}

/** Every match of a detector's pattern, in order, and the ones glued to the end of another. */
function* matchesOf({ pattern, glued }: FormatDetector, text: string): Generator<RegExpExecArray> {
  // copies: `lastIndex` is this search's own
  const first = new RegExp(pattern.source, pattern.flags);
  const next = glued === undefined ? undefined : new RegExp(glued.source, glued.flags);
  for (let match = first.exec(text); match !== null; match = first.exec(text)) {
    yield match;
    if (next === undefined) continue;
    next.lastIndex = first.lastIndex;
    for (let after = next.exec(text); after !== null; after = next.exec(text)) {
      yield after;
      first.lastIndex = next.lastIndex;
    }
  }
}

/** A range, and where what tells it begins: the name before a password. */
interface ToldRange extends FoundRange {
  readonly toldFrom: number;
}

function rangesOf(detector: FormatDetector, rank: number, text: string): ToldRange[] {
  const found: ToldRange[] = [];
  for (const match of matchesOf(detector, text)) {
    const range = rangeOf(match);
    if (range === undefined) continue;
    const [start, matchEnd] = range;
    const end = detector.endOf === undefined ? matchEnd : detector.endOf(text, start, matchEnd);
    if (detector.isValid !== undefined && !detector.isValid(text.slice(start, end))) continue;
    found.push({ start, end, kind: detector.kind, rank, toldFrom: Math.min(match.index, start) });
  }
  return found;
}

/** The values with a sign written as a code, in them or in the name before them, once or in JSON inside JSON: found in what the text reads as. */
function codedRangesOf(detector: FormatDetector, rank: number, text: string): FoundRange[] {
  const found = new Map<string, FoundRange>();
  for (const reading of readingsOf(text))
    for (const range of rangesOf(detector, rank, reading.text)) {
      const place = placeOf(text, reading, range.start, range.end);
      // one with no code in it is found in the text as it stands
      if (placeOf(text, reading, range.toldFrom, range.end).written !== undefined)
        found.set(`${String(place.start)}:${String(place.end)}`, { ...range, ...place });
    }
  return [...found.values()];
}

const QUOTED = FORMAT_DETECTORS.findIndex(({ pattern }) => pattern === QUOTED_PASSWORD);

/**
 * `found` without what a password in quotes seems to hold (`"password": "a password=b"`): it is that password's part, and with no quote
 * of its own to end at it would hide the text after the closing one.
 */
function withoutNamesInPasswords(found: readonly FoundRange[]): readonly FoundRange[] {
  const quoted = found
    .filter(({ rank }) => rank === QUOTED)
    .sort((one, two) => one.start - two.start);
  if (quoted.length === 0) return found;
  const inside = new Set<FoundRange>();
  let [next, until] = [0, 0];
  const passwords = found.filter(({ kind, rank }) => kind === PiiKind.Password && rank !== QUOTED);
  for (const range of passwords.sort((one, two) => one.start - two.start)) {
    for (; (quoted[next]?.start ?? Infinity) <= range.start; next += 1)
      until = Math.max(until, quoted[next]?.end ?? 0);
    if (range.start < until) inside.add(range);
  }
  return found.filter((range) => !inside.has(range));
}

/** Every range of the given kinds the format detectors find in `text`, validated. */
export function findFormatRanges(text: string, kinds: ReadonlySet<PiiKind>): readonly FoundRange[] {
  if (kinds.size === 0 || text === "") return [];
  const isCoded = hasCodedSign(text);
  const all = FORMAT_DETECTORS.flatMap((detector, rank) => {
    if (!kinds.has(detector.kind)) return [];
    const found = rangesOf(detector, rank, text);
    return isCoded && detector.hasCodedSigns === true
      ? [...found, ...codedRangesOf(detector, rank, text)]
      : found;
  });
  return withoutNamesInPasswords(all);
}
