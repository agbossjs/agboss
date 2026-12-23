/**
 * A private key's block (#120 AC3, review 0.1.4): from its BEGIN line to its END line — or, for a block cut short (a truncated output, a
 * stream that stopped), to its last line of base64, whatever stands between its lines: line numbers, a log's prefix, a comment, markup.
 * A BEGIN line with no such line within reach is only named by the text: it holds no key and hides nothing after it.
 */

/** A BEGIN line, with its END line when one follows before the next block begins. */
export const PRIVATE_KEY =
  /(?<begin>-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----)(?:(?:(?!-----BEGIN )[\s\S])+?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----)?/dg;

/** A BEGIN line still being said (`-----BEGIN RSA PRIV`). */
const PARTIAL_BEGIN = /-----BEGIN [A-Z ]*-{0,5}$/;

/** The shortest run of base64 taken for a line of a key: past it a key cut in its first line has told next to nothing. */
const KEY_RUN = 16;

/** How far after the BEGIN line, or after a line of the key, its next line may begin. */
const REACH = 1024;

/** The letters of an escape in JSON or in code: `n` of `\n`, `u000a`, `x0a`. */
const ESCAPED = /[nrtbfv]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}/y;

const isBase64 = (char: string): boolean => /^[A-Za-z0-9+/=]$/.test(char);

/** A run of base64 characters, `[start, end)`. */
interface Run {
  readonly start: number;
  readonly end: number;
}

/** Where a run of backslashes that begins at `at` ends, and whether it escapes a `/` (then it is inside a run of base64). */
function afterBackslashes(text: string, at: number, limit: number): readonly [number, boolean] {
  let end = at;
  while (end < limit && text.charAt(end) === "\\") end += 1;
  if (text.charAt(end) === "/" && end < limit) return [end + 1, true];
  ESCAPED.lastIndex = end;
  return [end + (ESCAPED.exec(text)?.[0].length ?? 0), false];
}

/** The runs of base64 characters of `text` from `from` to `limit`, read once from left to right. */
function* runsOf(text: string, from: number, limit: number): Generator<Run> {
  let start = -1;
  for (let at = from; at < limit;) {
    const char = text.charAt(at);
    const [next, isEscapedSlash] =
      char === "\\" ? afterBackslashes(text, at, limit) : [at + 1, false];
    const isInside = isEscapedSlash || isBase64(char);
    if (isInside && start < 0) start = at;
    if (!isInside && start >= 0) {
      yield { start, end: at };
      start = -1;
    }
    at = next;
  }
  if (start >= 0) yield { start, end: limit };
}

/**
 * Whether a run is the first line of a key and no word, name or path: letters of both cases, and a digit or `+` — or the letters every
 * PEM key begins with (`MI`, `MC`), whose first line has no digit for some twenty characters. After it any run long enough is a line:
 * one that was cut may hold no digit.
 */
const isFirstLine = (run: string): boolean =>
  /[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9+]|^M[A-Z]/.test(run);

const isDigit = (char: string): boolean => char >= "0" && char <= "9";
/** A space inside a line; none at the text's end. */
const isBlank = (char: string): boolean => /[^\S\r\n]/.test(char);

/** The first place from `at` on, not past `cap`, whose character is not of the kind. */
function past(is: (char: string) => boolean, text: string, at: number, cap: number): number {
  let end = at;
  while (end < cap && is(text.charAt(end))) end += 1;
  return end;
}

/**
 * Where `gap`, read again from `at` on, ends in the text: character by character, a number in it standing for any number (line numbers and
 * times differ from line to line) — but one at its very end, the end of an escape (`\u0009`), for itself. None when the text differs.
 */
function afterGapLike(gap: string, text: string, at: number, cap: number): number | undefined {
  let place = at;
  for (let read = 0; read < gap.length;) {
    const char = gap.charAt(read);
    const numberEnd = past(isDigit, gap, read, gap.length);
    if (numberEnd > read && numberEnd < gap.length) {
      const end = past(isDigit, text, place, cap);
      if (end === place) return undefined;
      [read, place] = [numberEnd, end];
      continue;
    }
    if (place >= cap || text.charAt(place) !== char) return undefined;
    read += 1;
    place += 1;
  }
  return place;
}

/**
 * Where the key ends with its last line, shorter than the others: right after `end`, set off as the lines before it are (`gap`), and no
 * word of a sentence: it holds a digit or a sign of base64, or no other word follows it on its line. Read forward once, not farther
 * than a line of the key may begin.
 */
function lastLineEnd(text: string, end: number, limit: number, gap: string): number {
  const cap = Math.min(limit, end + REACH + KEY_RUN);
  const start = gap === "" ? undefined : afterGapLike(gap, text, end, cap);
  if (start === undefined) return end;
  const lineEnd = past(isBase64, text, start, cap);
  if (/[0-9+/=]/.test(text.slice(start, lineEnd))) return lineEnd;
  const next = past(isBlank, text, lineEnd, Math.min(text.length, lineEnd + REACH));
  return lineEnd === start || /[A-Za-z0-9]/.test(text.charAt(next)) ? end : lineEnd;
}

/** What the text after a BEGIN line holds of a key. */
export interface KeyText {
  /** Where its last line ends; none when the text holds none. */
  readonly end: number | undefined;
  /** Whether a line of it may still come: the text ends within reach of the last one, or inside a run that began there. */
  readonly isOpen: boolean;
}

/** The key's text after a BEGIN line that ends at `from`: every line of it that begins within reach of the one before. */
export function keyTextFrom(text: string, from: number): KeyText {
  const next = text.indexOf("-----BEGIN ", from);
  const limit = next < 0 ? text.length : next;
  let last = from;
  let gap = "";
  let isOpen = false;
  for (const { start, end } of runsOf(text, from, limit)) {
    if (start - last > REACH) break;
    isOpen = end === text.length;
    if (end - start < KEY_RUN) continue;
    if (last === from && !isFirstLine(text.slice(start, end))) continue;
    gap = text.slice(last, start);
    last = end;
  }
  return {
    end: last === from ? undefined : lastLineEnd(text, last, limit, gap),
    isOpen: limit === text.length && (isOpen || text.length - last <= REACH),
  };
}

/** Where a block found by `PRIVATE_KEY` ends: its END line, else its key's last line; its start when it holds no key. */
export const privateKeyEndOf = (text: string, start: number, end: number): number =>
  text.slice(start, end).includes("-----END ") ? end : (keyTextFrom(text, end).end ?? start);

/** Where a private key begins that `text` may end inside; negative for none. */
export function openPrivateKeyAt(text: string): number {
  for (const block of text.matchAll(PRIVATE_KEY))
    if (block[0] === block.groups?.begin && keyTextFrom(text, block.index + block[0].length).isOpen)
      return block.index;
  return text.search(PARTIAL_BEGIN);
}
