import type { PiiKind } from "../kinds.js";
import { FORMAT_DETECTORS, type FormatDetector } from "./formats.js";

/** A range a detector found: `[start, end)` of the text, and its kind. */
export interface FoundRange {
  readonly start: number;
  readonly end: number;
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

function rangesOf(detector: FormatDetector, rank: number, text: string): FoundRange[] {
  const found: FoundRange[] = [];
  for (const match of matchesOf(detector, text)) {
    const range = rangeOf(match);
    if (range === undefined) continue;
    const [start, matchEnd] = range;
    const end = detector.endOf === undefined ? matchEnd : detector.endOf(text, start, matchEnd);
    if (detector.isValid !== undefined && !detector.isValid(text.slice(start, end))) continue;
    found.push({ start, end, kind: detector.kind, rank });
  }
  return found;
}

/** Every range of the given kinds the format detectors find in `text`, validated. */
export function findFormatRanges(text: string, kinds: ReadonlySet<PiiKind>): FoundRange[] {
  if (kinds.size === 0 || text === "") return [];
  return FORMAT_DETECTORS.flatMap((detector, rank) =>
    kinds.has(detector.kind) ? rangesOf(detector, rank, text) : [],
  );
}
