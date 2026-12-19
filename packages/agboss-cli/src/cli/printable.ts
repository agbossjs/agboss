/**
 * Text that came from a model, a tool or a stranger, made safe to write to an operator's terminal (#1613): every C0 and C1
 * control but the line feed and the tab — an escape (a screen cleared, a line faked, a hyperlink, a clipboard written by OSC 52),
 * a carriage return, a bell, DEL — is written as `\xNN`, so it shows and does nothing.
 */
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu;

/** `text` with its controls shown as `\xNN`. */
export const printable = (text: string): string =>
  text.replace(CONTROL, (found) => `\\x${(found.codePointAt(0) ?? 0).toString(16).padStart(2, "0")}`);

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
