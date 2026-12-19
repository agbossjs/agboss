/**
 * Text that came from a model, a tool or a stranger, made safe to write to an operator's terminal (#1613): every control (Unicode
 * Cc: C0, DEL and C1 — an escape: a screen cleared, a line faked, a hyperlink, a clipboard written by OSC 52; a carriage return, a
 * bell), every format character (Cf: the bidi overrides and isolates U+202A–202E and U+2066–2069, the zero-width characters,
 * U+FEFF — what reorders or hides what the operator reads) and the line and paragraph separators U+2028 and U+2029, except the line
 * feed and the tab, is written as `\u{hex}`, so it shows and does nothing.
 */
const UNSAFE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/** `text` with its controls and format characters shown as `\u{hex}`. */
export const printable = (text: string): string =>
  text.replace(UNSAFE, (found) =>
    found === "\n" || found === "\t" ? found : `\\u{${(found.codePointAt(0) ?? 0).toString(16)}}`,
  );

/** `value` with every string in it made printable: what an event is before it is told to a person. */
export function printableDeep<T>(value: T): T {
  if (typeof value === "string") return printable(value) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => printableDeep(item)) as T;
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [printable(key), printableDeep(item)]),
    ) as T;
  return value;
}
