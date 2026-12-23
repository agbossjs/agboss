import { isDeepStrictEqual } from "node:util";
import { PiiAction, PiiActionKind } from "./actions.js";
import { PiiKind } from "./kinds.js";
import type { PiiFinding } from "./masking.js";

/** What findings that overlap leave of each other's actions, before each character is given to one of them (`overlaps.ts`). */

/** Formats made of groups of digits: the broad pattern of a phone number matches them too. */
const DIGIT_KINDS: ReadonlySet<PiiKind | undefined> = new Set([
  PiiKind.UsSsn,
  PiiKind.UsItin,
  PiiKind.UsEin,
  PiiKind.IsraeliId,
  PiiKind.CardNumber,
  PiiKind.Iban,
  PiiKind.IpAddress,
  PiiKind.GeoCoordinates,
]);

const byStart = (first: PiiFinding, second: PiiFinding): number =>
  first.start - second.start || first.rank - second.rank;

/** The findings without the phone numbers that are digits of a card, an IBAN or the like: a phone rule says nothing of those. */
function withoutDigitsOfOthers(findings: readonly PiiFinding[]): PiiFinding[] {
  const kept: PiiFinding[] = [];
  let digitsEnd = 0;
  const isPhone = ({ kind }: PiiFinding): boolean => kind === PiiKind.Phone;
  // of two that begin together the one of digits is read first
  const ordered = [...findings].sort(
    (first, second) =>
      first.start - second.start || Number(isPhone(first)) - Number(isPhone(second)),
  );
  for (const finding of ordered) {
    if (DIGIT_KINDS.has(finding.kind)) digitsEnd = Math.max(digitsEnd, finding.end);
    if (!isPhone(finding) || finding.end > digitsEnd) kept.push(finding);
  }
  return kept;
}

const isSame = (first: PiiFinding, second: PiiFinding): boolean =>
  first.start === second.start &&
  first.end === second.end &&
  isDeepStrictEqual(first.action, second.action);

/**
 * The findings, in text order, a value shown in part masked whole when it overlaps another one: what it would show may be the other's
 * (the last digits of an ID at the end of a line). Two policies that show the same part of the same value agree.
 */
export function withSafeParts(findings: readonly PiiFinding[]): PiiFinding[] {
  const ordered = withoutDigitsOfOthers(findings).sort(byStart);
  const distinct = ordered.filter((finding, at) => {
    const before = ordered[at - 1];
    return before === undefined || !isSame(before, finding);
  });
  let end = 0;
  return distinct.map((finding, at) => {
    const isOverlapped =
      finding.start < end || (distinct[at + 1]?.start ?? finding.end) < finding.end;
    end = Math.max(end, finding.end);
    return isOverlapped && finding.action.kind === PiiActionKind.MaskPart
      ? { ...finding, action: PiiAction.mask() }
      : finding;
  });
}
