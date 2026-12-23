/**
 * A private key's block (#120 AC3, review 0.1.4): from its BEGIN line to its END line — or, for a block cut short (a truncated output, a
 * stream that stopped), as far as the text after the BEGIN line looks like a key. A BEGIN line that ordinary text merely names holds
 * no key and hides nothing after it.
 */

/** A BEGIN line, with its END line when one follows before the next block begins. */
export const PRIVATE_KEY =
  /(?<begin>-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----)(?:(?:(?!-----BEGIN )[\s\S])+?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----)?/dg;

/** What stands between the lines of a key: whitespace, quotes and other signs, and a line break as JSON or code escapes it. */
const GAP = /(?:\\+(?:u[0-9A-Fa-f]{4}|[rnt])|[^A-Za-z0-9+/=])*/y;
/** Base64, its `/` as some JSON writers escape it. */
const BASE64 = /(?:[A-Za-z0-9+/=]|\\+\/)+/y;
/** The lines a PEM or PGP block may have before its base64: only an encrypted PEM's say by themselves that a key follows. */
const HEADER_LINE = /(?:(?<isKey>Proc-Type|DEK-Info)|Version|Comment|Hash|Charset):[^\n\\]*/y;
const LINE_BREAK = /[\r\n]|\\+(?:[rn]|u000[AaDd])/;

/** The shortest run of base64 that no ordinary word is taken for. */
const KEY_RUN = 16;

const readAt = (pattern: RegExp, text: string, at: number): RegExpExecArray | null => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

/** How far the text after a BEGIN line looks like a key. */
export interface KeyText {
  /** Its end; none when nothing of it does. */
  readonly end: number | undefined;
  /** Whether the text ended before a word that is of no key. */
  readonly isOpen: boolean;
}

/** One part of the text after a BEGIN line, and where it ends. */
interface Part {
  readonly kind: "key" | "word" | "neither";
  readonly end: number;
  /** What stands before it. */
  readonly gap: string;
}

function partOf(text: string, at: number, gap: string): Part {
  const header = readAt(HEADER_LINE, text, at);
  if (header !== null) {
    const kind = header.groups?.isKey === undefined ? "neither" : "key";
    return { kind, end: at + header[0].length, gap };
  }
  const run = readAt(BASE64, text, at)?.[0] ?? "";
  const end = at + run.length;
  if (run.length >= KEY_RUN) return { kind: "key", end, gap };
  // the signs between two strings of code (`" + "`) are of no word
  return { kind: /[A-Za-z0-9]/.test(run) ? "word" : "neither", end, gap };
}

function* partsFrom(text: string, from: number): Generator<Part> {
  for (let at = from; ;) {
    const gap = readAt(GAP, text, at)?.[0] ?? "";
    at += gap.length;
    if (at >= text.length) return;
    const part = partOf(text, at, gap);
    yield part;
    at = part.end;
  }
}

/** Whether a short run of base64 is a key's last line: right under a longer one — dashes begin the next block, or a list. */
const isLastLine = (gap: string): boolean => LINE_BREAK.test(gap) && !gap.includes("-");

/**
 * The key's text from `from` on: header lines, then lines of base64 of at least `KEY_RUN` characters; the last line may be shorter. It
 * ends at the first other word.
 */
export function keyTextFrom(text: string, from: number): KeyText {
  let end: number | undefined;
  for (const part of partsFrom(text, from)) {
    if (part.kind === "key") end = part.end;
    if (part.kind === "word") {
      const isOfKey = end !== undefined && isLastLine(part.gap);
      return { end: isOfKey ? part.end : end, isOpen: part.end >= text.length };
    }
  }
  return { end, isOpen: true };
}

/** Where a block found by `PRIVATE_KEY` ends: its END line, else its key's text; its start when it holds no key. */
export function privateKeyEndOf(text: string, start: number, end: number): number {
  const begin = new RegExp(PRIVATE_KEY.source).exec(text.slice(start, end))?.groups?.begin ?? "";
  if (start + begin.length < end) return end;
  return keyTextFrom(text, end).end ?? start;
}

/** A BEGIN line still being said (`-----BEGIN RSA PRIV`). */
const PARTIAL_BEGIN = /-----BEGIN [A-Z ]*-{0,5}$/;

/**
 * How much text that is of no key a block still waits through for its END line: a text being said may put a comment between the BEGIN
 * line and the key. Past it the BEGIN line was only named.
 */
const COMMENT_CAP = 1024;

/** Where a private key begins that `text` may end inside; negative for none. */
export function openPrivateKeyAt(text: string): number {
  for (const block of text.matchAll(PRIVATE_KEY)) {
    const after = block.index + block[0].length;
    if (block[0] !== block.groups?.begin) continue;
    const { end, isOpen } = keyTextFrom(text, after);
    if (isOpen || text.length - (end ?? after) < COMMENT_CAP) return block.index;
  }
  return text.search(PARTIAL_BEGIN);
}
