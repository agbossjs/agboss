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

/** A run of base64 characters, `[start, end)`; `line` is what it reads as, its escapes undone. */
interface Run {
  readonly start: number;
  readonly end: number;
  readonly line: string;
}

/** The character written at `at`, and where the next one begins: an escape and all its backslashes are one (`\/`, `\u002B` for `+`). */
function charAt(text: string, at: number, limit: number): readonly [string, number] {
  let end = at;
  while (end < limit && text.charAt(end) === "\\") end += 1;
  if (end === at) return [text.charAt(at), at + 1];
  if (text.charAt(end) === "/" && end < limit) return ["/", end + 1];
  ESCAPED.lastIndex = end;
  const [escaped = ""] = ESCAPED.exec(text) ?? [];
  // a letter alone (`n`) stands for a break or a gap
  const char = String.fromCharCode(Number.parseInt(escaped.slice(1) || "0", 16));
  return [char, end + escaped.length];
}

/** The run of base64 that begins at `start`: an empty one when no such character stands there. */
function runAt(text: string, start: number, limit: number): Run {
  const chars: string[] = [];
  let end = start;
  while (end < limit) {
    const [char, next] = charAt(text, end, limit);
    if (!isBase64(char)) break;
    chars.push(char);
    end = next;
  }
  return { start, end, line: chars.join("") };
}

/** The runs of base64 characters of `text` from `from` to `limit`, read once from left to right. */
function* runsOf(text: string, from: number, limit: number): Generator<Run> {
  for (let at = from; at < limit;) {
    const run = runAt(text, at, limit);
    if (run.line !== "") yield run;
    // the character that ended the run is none of the next
    [, at] = run.end < limit ? charAt(text, run.end, limit) : ["", limit];
  }
}

/**
 * Whether a run is the first line of a key and no word, name or path: letters of both cases, and a digit or `+` — or the letters every
 * PEM key begins with (`MI`, `MC`), whose first line has no digit for some twenty characters. After it any run long enough is a line:
 * one that was cut may hold no digit.
 */
const isFirstLine = (line: string): boolean =>
  /[a-z]/.test(line) && /[A-Z]/.test(line) && /[0-9+]|^M[A-Z]/.test(line);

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
  const { end: lineEnd, line } = runAt(text, start, limit);
  if (/[0-9+/=]/.test(line)) return lineEnd;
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
  for (const { start, end, line } of runsOf(text, from, limit)) {
    if (start - last > REACH) break;
    isOpen = end === text.length;
    if (line.length < KEY_RUN) continue;
    if (last === from && !isFirstLine(line)) continue;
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
