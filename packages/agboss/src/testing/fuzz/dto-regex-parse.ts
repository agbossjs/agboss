/**
 * The syntax of an anchored text pattern, read for generation (#1623): the part of JavaScript's
 * regular expressions a `@Text({ pattern })` / `@KeyText({ pattern })` is written in — literals,
 * classes, groups, alternation, quantifiers. What cannot be generated (a look-around, a
 * back-reference, a Unicode property) is refused by name: the generator never guesses. It reads the
 * `source` of a `RegExp` the engine already accepted, so a syntax error is never its to find.
 */

import {
  type CharRange,
  PRINTABLE,
  classEscapesOf,
  SIMPLE_ESCAPES,
  complementOf,
  single,
} from "./dto-regex-chars.js";
import { defined } from "../defined.js";

export type { CharRange } from "./dto-regex-chars.js";

/** What a pattern is made of. */
export type PatternNode =
  | { readonly kind: "chars"; readonly ranges: readonly CharRange[] }
  | { readonly kind: "seq"; readonly items: readonly PatternNode[] }
  | { readonly kind: "alt"; readonly options: readonly PatternNode[] }
  | RepeatNode;

/** A quantified atom: at least `min` times, at most `max` (none: open). */
export interface RepeatNode {
  readonly kind: "repeat";
  readonly node: PatternNode;
  readonly min: number;
  readonly max: number | undefined;
}

/** A pattern the generator cannot read. */
export class UnsupportedPatternError extends Error {
  override name = "UnsupportedPatternError";

  constructor(what: string) {
    super(`its pattern cannot be generated: ${what}`);
  }
}

/** A reader over a pattern's source. */
class Reader {
  at = 0;
  /** `isUnicode`: the pattern's `u` / `v` flag — `\u{…}` is a code point only then. */
  constructor(
    readonly source: string,
    readonly isUnicode: boolean,
  ) {}

  get isDone(): boolean {
    return this.at >= this.source.length;
  }

  peek(): string {
    return this.source.charAt(this.at);
  }

  /** The next character; the source's end is `UnsupportedPatternError`: a source the engine accepted never reads past it. */
  take(): string {
    if (this.isDone) throw new UnsupportedPatternError("unexpected end of the pattern");
    const char = this.peek();
    this.at += 1;
    return char;
  }

  startsWith(text: string): boolean {
    return this.source.startsWith(text, this.at);
  }
}

/** The escape letters that name what cannot be generated: a back-reference, a property, a control, a non-boundary. */
const REFUSED_ESCAPES = "123456789pPkcB";

/** A character's code by its hex digits: `\xHH`, `\uHHHH`, `\u{H…}` (with the `u` flag). */
function numericEscape(reader: Reader, letter: string): number {
  if (letter === "u" && reader.isUnicode && reader.peek() === "{") {
    const close = reader.source.indexOf("}", reader.at);
    const digits = reader.source.slice(reader.at + 1, close);
    reader.at = close + 1;
    return Number.parseInt(digits, 16);
  }
  const length = letter === "x" ? 2 : 4;
  const digits = reader.source.slice(reader.at, reader.at + length);
  // too few hex digits: the letter itself (`\x` and `\u` escape themselves without the `u` flag)
  if (digits.length !== length || !/^[0-9a-f]+$/i.test(digits)) return letter.charCodeAt(0);
  reader.at += length;
  return Number.parseInt(digits, 16);
}

/** One escape after its backslash: a class, or one character's code (`\b` a backspace: in a class only). */
function escapeOf(reader: Reader): readonly CharRange[] {
  const letter = reader.take();
  const asClass = classEscapesOf().get(letter);
  if (asClass !== undefined) return asClass;
  const simple = SIMPLE_ESCAPES.get(letter);
  if (simple !== undefined) return [single(simple)];
  if (letter === "x" || letter === "u") return [single(numericEscape(reader, letter))];
  if (REFUSED_ESCAPES.includes(letter)) throw new UnsupportedPatternError(`\\${letter}`);
  return [single(letter.charCodeAt(0))];
}

/** One member of a `[...]` class: a character or an escape. */
function classMember(reader: Reader): readonly CharRange[] {
  const char = reader.take();
  return char === "\\" ? escapeOf(reader) : [single(char.charCodeAt(0))];
}

/** What follows a class's member: a range `a-z` when the member is one character, else the member. */
function rangeFrom(reader: Reader, members: readonly CharRange[]): readonly CharRange[] {
  // a member is never empty: a character, or a class escape's ranges
  const first = defined(members[0]);
  const isOne = members.length === 1 && first[0] === first[1];
  if (!isOne || reader.peek() !== "-" || reader.source.charAt(reader.at + 1) === "]")
    return members;
  reader.take();
  const last = defined(classMember(reader)[0]);
  return [[first[0], last[1]]];
}

/** A `[...]` class, the `[` taken. */
function classOf(reader: Reader): PatternNode {
  const isNegated = reader.peek() === "^";
  if (isNegated) reader.take();
  const ranges: CharRange[] = [];
  while (reader.peek() !== "]") ranges.push(...rangeFrom(reader, classMember(reader)));
  reader.take();
  return { kind: "chars", ranges: isNegated ? complementOf(ranges) : ranges };
}

/** The `{n}`, `{n,}` or `{n,m}` that follows an atom, when it is one (else the `{` is a character). */
function bracesOf(reader: Reader): readonly [number, number | undefined] | undefined {
  const found = /^\{(\d+)(,(\d*))?\}/.exec(reader.source.slice(reader.at));
  if (found === null) return undefined;
  reader.at += found[0].length;
  const min = Number(found[1]);
  if (found[2] === undefined) return [min, min];
  return [min, found[3] === "" ? undefined : Number(found[3])];
}

/** The bounds of the quantifier at the reader, taken; `undefined` when none follows. */
function quantifierOf(reader: Reader): readonly [number, number | undefined] | undefined {
  const next = reader.peek();
  if (next === "{") return bracesOf(reader);
  const bounds = QUANTIFIERS.get(next);
  if (bounds !== undefined) reader.take();
  return bounds;
}

/** The one-character quantifiers. */
const QUANTIFIERS: ReadonlyMap<string, readonly [number, number | undefined]> = new Map([
  ["*", [0, undefined]],
  ["+", [1, undefined]],
  ["?", [0, 1]],
]);

/** An atom with the quantifier that follows it. */
function quantified(reader: Reader, atom: PatternNode): PatternNode {
  const bounds = quantifierOf(reader);
  if (bounds === undefined) return atom;
  // a lazy quantifier reaches the same strings
  if (reader.peek() === "?") reader.take();
  return { kind: "repeat", node: atom, min: bounds[0], max: bounds[1] };
}

const EMPTY: PatternNode = { kind: "seq", items: [] };

/** An escape outside a class: a word boundary (nothing to write), else its characters. */
function escapedAtom(reader: Reader): PatternNode {
  if (reader.peek() !== "b") return { kind: "chars", ranges: escapeOf(reader) };
  reader.take();
  return EMPTY;
}

/** One atom: a group, a class, `.`, an escape, an anchor or a character. */
function atomOf(reader: Reader): PatternNode {
  const char = reader.take();
  switch (char) {
    case "(":
      return groupOf(reader);
    case "[":
      return classOf(reader);
    case ".":
      return { kind: "chars", ranges: [PRINTABLE] };
    case "^":
    case "$":
      return EMPTY;
    case "\\":
      return escapedAtom(reader);
    default:
      return { kind: "chars", ranges: [single(char.charCodeAt(0))] };
  }
}

/** A group, the `(` taken: capturing, non-capturing or named; a look-around is refused. */
function groupOf(reader: Reader): PatternNode {
  if (reader.startsWith("?:")) reader.at += 2;
  else if (reader.startsWith("?<=") || reader.startsWith("?<!") || !reader.startsWith("?<")) {
    if (reader.peek() === "?") throw new UnsupportedPatternError("a look-around");
  } else reader.at = reader.source.indexOf(">", reader.at) + 1;
  const inner = alternativesOf(reader);
  reader.take();
  return inner;
}

/** A sequence up to `|`, `)` or the end. */
function sequenceOf(reader: Reader): PatternNode {
  const items: PatternNode[] = [];
  while (!reader.isDone && reader.peek() !== "|" && reader.peek() !== ")")
    items.push(quantified(reader, atomOf(reader)));
  return { kind: "seq", items };
}

/** Alternatives up to `)` or the end. */
function alternativesOf(reader: Reader): PatternNode {
  const options = [sequenceOf(reader)];
  while (reader.peek() === "|") {
    reader.take();
    options.push(sequenceOf(reader));
  }
  return options.length === 1 ? defined(options[0]) : { kind: "alt", options };
}

/** The tree of `source` — the `source` of a `RegExp` the engine accepted — read as its flags say. */
export const patternOf = (source: string, isUnicode = false): PatternNode =>
  alternativesOf(new Reader(source, isUnicode));
