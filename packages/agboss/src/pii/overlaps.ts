import { PiiActionKind } from "./actions.js";
import type { PiiFinding } from "./masking.js";
import { withSafeParts } from "./overlap-actions.js";
import type { PiiMatch } from "./pii-policy.decorator.js";

/** Findings that overlap, resolved: every character one of them covers is covered by exactly one of the result. */

const lengthOf = (finding: PiiMatch): number => finding.end - finding.start;

const isBlocked = (finding: PiiFinding): boolean => finding.action.kind === PiiActionKind.Block;

/** A blocked value first, whatever covers it: the call it is in is refused. */
const isBefore = (first: PiiFinding, second: PiiFinding): boolean =>
  isBlocked(first) !== isBlocked(second) ? isBlocked(first) : isLonger(first, second);

const isLonger = (first: PiiFinding, second: PiiFinding): boolean =>
  lengthOf(first) !== lengthOf(second)
    ? lengthOf(first) > lengthOf(second)
    : first.rank !== second.rank
      ? first.rank < second.rank
      : first.start < second.start;

/** The first of `kept` (in text order, apart from each other) that ends after `at`: a text of many findings is read by halves. */
function placeAfter(at: number, kept: readonly PiiFinding[]): number {
  let low = 0;
  let high = kept.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    // Stryker disable next-line OptionalChaining: equivalent — `low < high <= kept.length`, so `middle` is always in bounds
    if ((kept[middle]?.end ?? 0) > at) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** What `kept` leaves of a range. */
function uncovered(range: PiiMatch, kept: readonly PiiFinding[]): PiiMatch[] {
  const parts: PiiMatch[] = [];
  let { start } = range;
  for (const other of kept.slice(placeAfter(start, kept))) {
    if (other.start >= range.end) break;
    if (other.start > start) parts.push({ start, end: other.start });
    start = other.end;
  }
  if (start < range.end) parts.push({ start, end: range.end });
  return parts;
}

/** A finding cut to a part of its value: what an action would show of the whole value (its last digits) is not told of a part. */
const partOf = (finding: PiiFinding, { start, end }: PiiMatch): PiiFinding =>
  start === finding.start && end === finding.end
    ? finding
    : {
        ...finding,
        start,
        end,
        // what the whole value reads as is not told of a part (`withSafeParts` already replaced overlapping `MaskPart` with `mask()`)
        written: undefined,
      };

/**
 * Overlapping ranges: a blocked one wins, then the longest (#120 AC3), a tie by rank; what it leaves uncovered of the others is masked as theirs, so
 * no part of a value found stays clear. In text order.
 */
export function withoutOverlaps(findings: readonly PiiFinding[]): PiiFinding[] {
  const kept: PiiFinding[] = [];
  const ordered = withSafeParts(findings.filter((finding) => finding.end > finding.start)).sort(
    (first, second) => (isBefore(first, second) ? -1 : 1),
  );
  for (const finding of ordered)
    for (const part of uncovered(finding, kept))
      kept.splice(placeAfter(part.start, kept), 0, partOf(finding, part));
  return kept;
}
