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

/** `text` as a part of one line: its line feeds shown too, so a stored text never makes a line of its own. */
export const printableLine = (text: string): string => printable(text).replaceAll("\n", "\\u{a}");

/** A character as JSON may write it: each of its UTF-16 units as `\uXXXX`. */
const unitsOf = (found: string): string =>
  Array.from({ length: found.length }, (_, at) => found.charCodeAt(at))
    .map((unit) => `\\u${unit.toString(16).padStart(4, "0")}`)
    .join("");

/**
 * `value` as JSON that is safe on a terminal: `JSON.stringify` escapes C0 only, so DEL, C1 (U+009B alone begins an escape sequence),
 * the format characters and U+2028 / U+2029 are written as `\uXXXX`. It parses to the same value.
 */
export const jsonText = (value: unknown, indent?: number): string =>
  JSON.stringify(value, null, indent).replace(UNSAFE, (found) =>
    found === "\n" ? found : unitsOf(found),
  );

/** `value` as formatted JSON, a line each: for `say`, which shows a line feed inside a line of an operator's command as `\u{a}`. */
export const jsonLines = (value: unknown): string[] => jsonText(value ?? null, 2).split("\n");

/** What a reader sees nothing of: every default ignorable character (variation selectors, joiners, fillers) and the blank braille cell. */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\u2800]/gu;

/**
 * `value` as the JSON a person approves by (#1626): `jsonText`, and every character that shows nothing is written as `\uXXXX` too, an
 * emoji's joiners and variation selectors among them — hidden text fits in those as well.
 */
export const revealingJson = (value: unknown): string =>
  jsonText(value).replace(INVISIBLE, unitsOf);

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
