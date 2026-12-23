/**
 * The reader of a private key's text as it was before its last line was read by hand (PR 1774): what `private-key-scan.test.ts` holds the
 * scanner to. A pattern is built from the text here, so it may take long on hostile text: for the test's corpus only.
 */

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

/** What stood before a line of the key, its numbers left open: line numbers and times differ from line to line. */
const likeGap = (gap: string): RegExp =>
  new RegExp(
    `${gap.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\d+/g, "\\d+")}(?<line>[A-Za-z0-9+/=]+)(?![^\\S\\r\\n]*[A-Za-z0-9])`,
    "y",
  );

/** Where the key ends with its last line, shorter than the others: right after `end`, set off as the lines before it are. */
function lastLineEnd(text: string, end: number, limit: number, gap: string): number {
  const like = likeGap(gap);
  like.lastIndex = end;
  const line = like.exec(text);
  return line === null || gap === "" || like.lastIndex > limit ? end : like.lastIndex;
}

/** What the text after a BEGIN line holds of a key. */
interface KeyText {
  /** Where its last line ends; none when the text holds none. */
  readonly end: number | undefined;
  /** Whether a line of it may still come: the text ends within reach of the last one, or inside a run that began there. */
  readonly isOpen: boolean;
}

/** The key's text after a BEGIN line that ends at `from`: every line of it that begins within reach of the one before. */
export function keyTextByPattern(text: string, from: number): KeyText {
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
