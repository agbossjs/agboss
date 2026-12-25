/** A date (UTC), or a time that says its offset: what `Date` would guess of any other text is not what was meant. */
const ISO_8601 =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/u;

/** What a request names an instant with, as its refusal says it. */
export const INSTANT_FORM = "an ISO 8601 date, or a time with its offset";

/** The instant `text` names; `undefined` when it names none. */
export function instantOf(text: string): Date | undefined {
  const at = new Date(text);
  return ISO_8601.test(text) && !Number.isNaN(at.getTime()) ? at : undefined;
}
