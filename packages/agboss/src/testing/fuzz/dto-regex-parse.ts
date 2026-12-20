/**
 * The syntax of an anchored text pattern, read for generation (#1623): the part of JavaScript's
 * regular expressions a `@Text({ pattern })` / `@KeyText({ pattern })` is written in — literals,
 * classes, groups, alternation, quantifiers. What cannot be generated (a look-around, a
 * back-reference, a Unicode property) is refused by name: the generator never guesses.
 */

import {
  type CharRange,
  PRINTABLE,
  SIMPLE_ESCAPES,
  classEscapeOf,
  complementOf,
  single,
} from "./dto-regex-chars.js";

export type { CharRange } from "./dto-regex-chars.js";

/** What a pattern is made of. */
export type PatternNode =
  | { readonly kind: "chars"; readonly ranges: readonly CharRange[] }
  | { readonly kind: "seq"; readonly items: readonly PatternNode[] }
  | { readonly kind: "alt"; readonly options: readonly PatternNode[] }
  | {
      readonly kind: "repeat";
      readonly node: PatternNode;
      readonly min: number;
      readonly max: number | undefined;
    };

/** A pattern the generator cannot read. */
export class UnsupportedPatternError extends Error {
  override name = "UnsupportedPatternError";
}

/** A reader over a pattern's source. */
class Reader {
  at = 0;
  constructor(readonly source: string) {}

  get isDone(): boolean {
    return this.at >= this.source.length;
  }

  peek(): string {
    return this.source.charAt(this.at);
  }

  take(): string {
    const char = this.source.charAt(this.at);
    this.at += 1;
    return char;
  }

  startsWith(text: string): boolean {
    return this.source.startsWith(text, this.at);
  }
}

/** The code of a numeric escape (`\xHH`, `\uHHHH`, `\u{H…}`) after its letter. */
function numericEscape(reader: Reader, letter: string): number {
  const braced = letter === "u" && reader.peek() === "{";
  const close = braced ? reader.source.indexOf("}", reader.at) : -1;
  const digits = braced
    ? reader.source.slice(reader.at + 1, close)
    : reader.source.slice(reader.at, reader.at + (letter === "x" ? 2 : 4));
  if (!/^[0-9a-fA-F]+$/.test(digits)) throw new UnsupportedPatternError(`\\${letter}${digits}`);
  reader.at += braced ? digits.length + 2 : digits.length;
  return Number.parseInt(digits, 16);
}

/** One escape after its backslash: a class, or one character's code. */
function escapeOf(reader: Reader, inClass: boolean): readonly CharRange[] {
  const letter = reader.take();
  const asClass = classEscapeOf(letter);
  if (asClass !== undefined) return asClass;
  const simple = SIMPLE_ESCAPES[letter];
  if (simple !== undefined) return [single(simple)];
  if (letter === "x" || letter === "u") return [single(numericEscape(reader, letter))];
  if (letter === "b" && inClass) return [single(0x08)];
  if (/[1-9pPkcBb]/.test(letter) || letter === "") throw new UnsupportedPatternError(`\\${letter}`);
  return [single(letter.codePointAt(0) ?? 0)];
}

/** One member of a `[...]` class: a character or an escape. */
function classMember(reader: Reader): readonly CharRange[] {
  const char = reader.take();
  if (char === "\\") return escapeOf(reader, true);
  return [single(char.codePointAt(0) ?? 0)];
}

/** A `[...]` class, the `[` taken. */
function classOf(reader: Reader): PatternNode {
  const isNegated = reader.peek() === "^";
  if (isNegated) reader.take();
  const ranges: CharRange[] = [];
  while (!reader.isDone && reader.peek() !== "]") {
    const members = classMember(reader);
    const only = members.length === 1 ? members[0] : undefined;
    ranges.push(...(only === undefined ? members : rangeFrom(reader, only)));
  }
  if (reader.isDone) throw new UnsupportedPatternError("an unclosed [");
  reader.take();
  return { kind: "chars", ranges: isNegated ? complementOf(ranges) : ranges };
}

/** What follows a class's first member: a range `a-z`, or the member alone. */
function rangeFrom(reader: Reader, first: CharRange): readonly CharRange[] {
  const isRange = reader.peek() === "-" && reader.source.charAt(reader.at + 1) !== "]";
  if (!isRange || first[0] !== first[1]) return [first];
  reader.take();
  const last = classMember(reader)[0];
  if (last === undefined || last[0] < first[0]) throw new UnsupportedPatternError("a bad range");
  return [[first[0], last[1]]];
}

/** The `{n}`, `{n,}` or `{n,m}` that follows an atom, when it is one. */
function bracesOf(reader: Reader): readonly [number, number | undefined] | undefined {
  const found = /^\{(\d+)(,(\d*))?\}/.exec(reader.source.slice(reader.at));
  if (found === null) return undefined;
  reader.at += found[0].length;
  const min = Number(found[1]);
  if (found[2] === undefined) return [min, min];
  return [min, found[3] === "" || found[3] === undefined ? undefined : Number(found[3])];
}

/** An atom with the quantifier that follows it. */
function quantified(reader: Reader, atom: PatternNode): PatternNode {
  const next = reader.peek();
  let bounds: readonly [number, number | undefined] | undefined;
  if (next === "*") bounds = [0, undefined];
  else if (next === "+") bounds = [1, undefined];
  else if (next === "?") bounds = [0, 1];
  if (bounds !== undefined) reader.take();
  else if (next === "{") bounds = bracesOf(reader);
  if (bounds === undefined) return atom;
  // a lazy quantifier reaches the same strings
  if (reader.peek() === "?") reader.take();
  return { kind: "repeat", node: atom, min: bounds[0], max: bounds[1] };
}

const EMPTY: PatternNode = { kind: "seq", items: [] };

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
    case "\\": {
      const letter = reader.peek();
      if (letter === "b" || letter === "B") {
        reader.take();
        return EMPTY;
      }
      return { kind: "chars", ranges: escapeOf(reader, false) };
    }
    default:
      return { kind: "chars", ranges: [single(char.codePointAt(0) ?? 0)] };
  }
}

/** A group, the `(` taken: capturing or not; a look-around or a named back-reference is refused. */
function groupOf(reader: Reader): PatternNode {
  if (reader.startsWith("?:")) reader.at += 2;
  else if (reader.startsWith("?<") && !reader.startsWith("?<=") && !reader.startsWith("?<!"))
    reader.at = reader.source.indexOf(">", reader.at) + 1;
  else if (reader.peek() === "?") throw new UnsupportedPatternError("a look-around");
  const inner = alternativesOf(reader);
  if (reader.take() !== ")") throw new UnsupportedPatternError("an unclosed (");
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
  return options.length === 1 && options[0] !== undefined ? options[0] : { kind: "alt", options };
}

/** The tree of `source` (a `RegExp`'s `.source`). */
export function patternOf(source: string): PatternNode {
  const reader = new Reader(source);
  const tree = alternativesOf(reader);
  if (!reader.isDone) throw new UnsupportedPatternError(`an unmatched ) at ${String(reader.at)}`);
  return tree;
}
