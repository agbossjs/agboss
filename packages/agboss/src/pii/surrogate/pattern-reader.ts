/**
 * The reader of the regex subset a surrogate can be made from (#885, decision 35): literals, `.`,
 * classes (`[A-Z0-9_-]`, `[^…]`), `\d \D \w \s \S` and escaped punctuation, groups (`(…)`, `(?:…)`),
 * alternation, `^` and `$`, and the greedy quantifiers `? * + {n} {n,} {n,m}`. Everything else —
 * lookarounds, backreferences, named groups, lazy quantifiers, `\b`, Unicode escapes, a repeated
 * group that holds an unbounded repeat (ReDoS), a pattern of more than 256 characters or nested
 * deeper than 8 groups — is unsupported.
 */
import {
  ALPHANUMERIC_POOL,
  chars,
  DIGITS,
  hasUnboundedRepeat,
  unsupported,
  WORD,
  type Node,
  type Range,
} from "./pattern-tree.js";

const MAX_DEPTH = 8;

const code = (char: string): number => char.codePointAt(0) ?? 0;

/** The escapes that stand for a class or a character, by the letter after the backslash. */
const ESCAPES: Readonly<Record<string, Node>> = {
  d: chars([DIGITS]),
  D: chars([DIGITS], true),
  w: chars(WORD),
  s: { type: "text", text: " " },
  S: chars(ALPHANUMERIC_POOL),
  n: { type: "text", text: "\n" },
  t: { type: "text", text: "\t" },
};

/** Where a character at the start of a term goes: the readers of the characters that open one. */
type Opener = (reader: Reader) => Node;

const OPENERS: Readonly<Record<string, Opener>> = {
  "(": (reader) => reader.group(),
  "[": (reader) => reader.charClass(),
  ".": () => chars(ALPHANUMERIC_POOL),
  "\\": (reader) => reader.escape(),
};

const STRAY = new Set(["?", "*", "+", "{", "}", "]"]);

/** A recursive-descent reader over the source of the pattern. */
export class Reader {
  private index = 0;
  private depth = 0;

  constructor(private readonly source: string) {}

  /** The whole pattern as a tree. */
  parse(): Node {
    const node = this.alternation();
    if (this.index < this.source.length) unsupported("an unbalanced parenthesis");
    return node;
  }

  private current(): string {
    return this.source.charAt(this.index);
  }

  private alternation(): Node {
    const options = [this.sequence()];
    while (this.current() === "|") {
      this.index += 1;
      options.push(this.sequence());
    }
    const only = options.length === 1 ? options[0] : undefined;
    return only ?? { type: "alt", options };
  }

  private sequence(): Node {
    const items: Node[] = [];
    while (this.index < this.source.length && !"|)".includes(this.current())) {
      const item = this.term();
      if (item !== undefined) items.push(item);
    }
    return { type: "seq", items };
  }

  private term(): Node | undefined {
    const char = this.current();
    if (char === "^" || char === "$") {
      this.index += 1;
      if (/[?*+{]/.test(this.current())) unsupported("a quantifier on an anchor");
      return undefined;
    }
    return this.quantified(this.atom());
  }

  private atom(): Node {
    const char = this.current();
    this.index += 1;
    if (STRAY.has(char)) return unsupported("a quantifier with nothing to repeat, or a bare brace");
    const opener = OPENERS[char];
    return opener === undefined ? { type: "text", text: char } : opener(this);
  }

  /** A group, after its `(`. */
  group(): Node {
    if (this.current() === "?") {
      if (!this.source.startsWith("?:", this.index))
        return unsupported(
          /^\?<?[=!]/.test(this.source.slice(this.index, this.index + 3))
            ? "a lookaround"
            : "a named group or a group flag",
        );
      this.index += 2;
    }
    this.depth += 1;
    if (this.depth > MAX_DEPTH) unsupported("groups nested too deep");
    const inner = this.alternation();
    if (this.current() !== ")") unsupported("an unbalanced parenthesis");
    this.index += 1;
    this.depth -= 1;
    return inner;
  }

  /** An escape, after its backslash: what it stands for. */
  escape(): Node {
    const char = this.current();
    if (char === "") return unsupported("a trailing backslash");
    this.index += 1;
    const known = Object.hasOwn(ESCAPES, char) ? ESCAPES[char] : undefined;
    if (known !== undefined) return known;
    if (/[1-9]/.test(char)) return unsupported("a backreference");
    if (/[a-zA-Z0-9]/.test(char)) return unsupported(`the escape \\${char}`);
    return { type: "text", text: char };
  }

  /** A class, after its `[`. */
  charClass(): Node {
    const negated = this.current() === "^";
    if (negated) this.index += 1;
    const ranges: Range[] = [];
    while (this.index < this.source.length && this.current() !== "]") this.classItem(ranges);
    if (this.current() !== "]") unsupported("an unclosed class");
    this.index += 1;
    if (ranges.length === 0) unsupported("an empty class");
    return chars(ranges, negated);
  }

  /** One member of a class, or a range of two: added to `ranges`. */
  private classItem(ranges: Range[]): void {
    const low = this.classMember(ranges);
    if (low === undefined) return;
    const isRange =
      this.current() === "-" &&
      this.index + 1 < this.source.length &&
      this.source.charAt(this.index + 1) !== "]";
    if (!isRange) {
      ranges.push([low, low]);
      return;
    }
    this.index += 1;
    const high = this.classMember(ranges);
    if (high === undefined || high < low) unsupported("a class range");
    else ranges.push([low, high]);
  }

  /** A character of a class (returned, for a range) or a shorthand class (added to `ranges`). */
  private classMember(ranges: Range[]): number | undefined {
    const char = this.current();
    this.index += 1;
    if (char !== "\\") return code(char);
    const node = this.escape();
    if (node.type === "text") return code(node.text);
    if (node.type === "chars" && !node.negated) ranges.push(...node.ranges);
    else unsupported("a negated shorthand inside a class");
    return undefined;
  }

  private quantified(atom: Node): Node {
    const bounds = this.quantifier();
    if (bounds === undefined) return atom;
    if (/[?+]/.test(this.current())) unsupported("a lazy or possessive quantifier");
    if (bounds[1] === undefined && hasUnboundedRepeat(atom))
      unsupported("a repeat of a repeat (ReDoS)");
    return { type: "repeat", node: atom, min: bounds[0], max: bounds[1] };
  }

  /** The bounds of the quantifier at the cursor (read past it); none when there is none. */
  private quantifier(): readonly [number, number | undefined] | undefined {
    const char = this.current();
    if (char === "{") return this.braces();
    const bounds: Readonly<Record<string, readonly [number, number | undefined]>> = {
      "?": [0, 1],
      "*": [0, undefined],
      "+": [1, undefined],
    };
    if (!Object.hasOwn(bounds, char)) return undefined;
    this.index += 1;
    return bounds[char];
  }

  private braces(): readonly [number, number | undefined] {
    const found = /^\{(\d{1,3})(?:(,)(\d{1,3})?)?\}/.exec(this.source.slice(this.index));
    if (found === null) return unsupported("a brace that is no quantifier");
    this.index += found[0].length;
    const min = Number(found[1]);
    const max =
      found[2] === undefined ? min : found[3] === undefined ? undefined : Number(found[3]);
    if (max !== undefined && max < min) unsupported("a quantifier range that runs backwards");
    return [min, max];
  }
}
