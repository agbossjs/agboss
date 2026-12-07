/** #1466: the lexer behind `freeVariablesOf` — what it keeps, what it drops, where it places a bracket. */
import { describe, expect, it } from "vitest";
import { closeOf, tokensOf, type Token } from "../../src/trust/free-variables-lexer.js";

const texts = (source: string): string[] => tokensOf(source).map((one) => one.text);
const kinds = (source: string): Token["kind"][] => tokensOf(source).map((one) => one.kind);

describe("tokensOf", () => {
  it("reads names, numbers, strings and punctuation with their kinds", () => {
    expect(tokensOf("a1 = 12.5e3 + 'x' - \"y\";")).toEqual([
      { text: "a1", kind: "id" },
      { text: "=", kind: "punct" },
      { text: "0", kind: "value" },
      { text: "+", kind: "punct" },
      { text: "'", kind: "value" },
      { text: "-", kind: "punct" },
      { text: '"', kind: "value" },
      { text: ";", kind: "punct" },
    ]);
  });

  it("names may start with _ or $ and hold digits", () => {
    expect(texts("_a $b c_1$ Z9")).toEqual(["_a", "$b", "c_1$", "Z9"]);
  });

  it("a number swallows its digits, dot, letters and underscores, and stops at an operator", () => {
    expect(texts("0x1F_a.5+2")).toEqual(["0", "+", "0"]);
    expect(texts("9")).toEqual(["0"]);
  });

  it("whitespace of every kind separates and is dropped", () => {
    expect(texts("a\n\tb \r\n c")).toEqual(["a", "b", "c"]);
  });

  it("a string drops its content, whatever brackets, escapes or the other quote it holds", () => {
    expect(texts(`x('a{b\\'c"d', "e(\\"f'")`)).toEqual(["x", "(", "'", ",", '"', ")"]);
    expect(texts(`'a\\\\' y`)).toEqual(["'", "y"]);
  });

  it("an unterminated string runs to the end of the source", () => {
    expect(texts("a 'bc")).toEqual(["a", "'"]);
    expect(texts("a 'b\\")).toEqual(["a", "'"]);
  });

  it("a line comment ends at the line break, a block comment at its closing", () => {
    expect(texts("a // x y\nb")).toEqual(["a", "b"]);
    expect(texts("a /* x */ b /* y\nz */ c")).toEqual(["a", "b", "c"]);
    expect(texts("a /* x * / b */ c")).toEqual(["a", "c"]);
  });

  it("a comment with no end runs to the end of the source", () => {
    expect(texts("a // x")).toEqual(["a"]);
    expect(texts("a /* x b")).toEqual(["a"]);
    expect(texts("a /*/ b")).toEqual(["a"]);
  });

  it("a lone slash divides after a name, a number, a closing bracket", () => {
    expect(texts("a / b")).toEqual(["a", "/", "b"]);
    expect(texts("1 / b")).toEqual(["0", "/", "b"]);
    expect(texts("(a) / b")).toEqual(["(", "a", ")", "/", "b"]);
    expect(texts("a[0] / b")).toEqual(["a", "[", "0", "]", "/", "b"]);
  });

  it.each([
    "=",
    ">",
    "return",
    "typeof",
    "(",
    ",",
    ":",
    "[",
    "!",
    "&",
    "|",
    "?",
    "{",
    "}",
    ";",
    "+",
    "-",
    "*",
    "%",
    "<",
    "~",
    "^",
  ])("a slash after %s starts a regex whose body is dropped", (before) => {
    const out = texts(`${before} /a(b/gi q`);
    expect(out.slice(-2)).toEqual(["/", "q"]);
    expect(out).not.toContain("a");
    expect(out).not.toContain("b");
    expect(out).not.toContain("gi");
  });

  it("a regex at the very start of a source starts one", () => {
    expect(texts("/a b/ c")).toEqual(["/", "c"]);
  });

  it("a regex keeps a slash inside a class, and an escaped slash, and reads its flags", () => {
    expect(texts("= /[/]x\\/y/gimsuy z")).toEqual(["=", "/", "z"]);
    expect(texts("= /[\\]/]x/ z")).toEqual(["=", "/", "z"]);
    expect(texts("= /a/ z")).toEqual(["=", "/", "z"]);
    expect(texts("= /[a]]/ z")).toEqual(["=", "/", "z"]);
  });

  it("a class closed before the slash ends at that slash", () => {
    expect(texts("= /[a]/ z")).toEqual(["=", "/", "z"]);
    expect(texts("= /[[]/ z")).toEqual(["=", "/", "z"]);
  });

  it("a regex with no end runs to the end of the source", () => {
    expect(texts("= /abc")).toEqual(["=", "/"]);
  });

  it("`=>` and `...` are one token each, and a lone `=` or `..` is not", () => {
    expect(texts("a => b ... c")).toEqual(["a", "=>", "b", "...", "c"]);
    expect(kinds("=>...")).toEqual(["punct", "punct"]);
    expect(texts("a = > b")).toEqual(["a", "=", ">", "b"]);
    expect(texts("a .. b")).toEqual(["a", ".", ".", "b"]);
    expect(texts("a == b")).toEqual(["a", "=", "=", "b"]);
    expect(texts("= >")).toEqual(["=", ">"]);
  });

  it("a template drops its text and keeps each `${ }` as parenthesised code", () => {
    expect(tokensOf("`a${x}b${y}c`")).toEqual([
      { text: "(", kind: "punct" },
      { text: "x", kind: "id" },
      { text: ")", kind: "punct" },
      { text: "(", kind: "punct" },
      { text: "y", kind: "id" },
      { text: ")", kind: "punct" },
      { text: "`", kind: "value" },
    ]);
    expect(texts("`plain`")).toEqual(["`"]);
  });

  it("a template's text holds brackets, quotes, a lone dollar and escapes harmlessly", () => {
    expect(texts("`($ {' \\` \\${a} ` b")).toEqual(["`", "b"]);
    expect(texts("`\\\\${a}` b")).toEqual(["(", "a", ")", "`", "b"]);
  });

  it("an unterminated template runs to the end of the source", () => {
    expect(texts("a `b")).toEqual(["a"]);
    expect(texts("a `b\\")).toEqual(["a"]);
  });

  it("braces inside a `${ }` and a nested template close the right one", () => {
    expect(texts("`${ {a: 1}.a }z${ `i${b}` }`")).toEqual([
      "(",
      "{",
      "a",
      ":",
      "0",
      "}",
      ".",
      "a",
      ")",
      "(",
      "(",
      "b",
      ")",
      "`",
      ")",
      "`",
    ]);
  });

  it("a `}` that closes an ordinary block inside a template literal part is not the template's end", () => {
    expect(texts("`${ (() => { return 1; })() } t` x")).toEqual([
      "(",
      "(",
      "(",
      ")",
      "=>",
      "{",
      "return",
      "0",
      ";",
      "}",
      ")",
      "(",
      ")",
      ")",
      "`",
      "x",
    ]);
  });

  it("a template after a closing `}` of a block still opens normally", () => {
    expect(texts("{ a } `${b}`")).toEqual(["{", "a", "}", "(", "b", ")", "`"]);
  });

  it("the depth of an unbalanced source does not end a template early", () => {
    expect(texts("} `${a}`")).toEqual(["}", "(", "a", ")", "`"]);
    expect(texts("{ `${a}` }")).toEqual(["{", "(", "a", ")", "`", "}"]);
  });
});

describe("tokensOf: more", () => {
  it("a regex and a template are values, a template's parts are punctuation", () => {
    expect(kinds("= /a/")).toEqual(["punct", "value"]);
    expect(kinds("`a${b}c`")).toEqual(["punct", "id", "punct", "value"]);
  });

  it("a quote's text holds `[` and `]` and they close nothing", () => {
    expect(texts("'a[b' c")).toEqual(["'", "c"]);
    expect(texts('"a]b" c')).toEqual(['"', "c"]);
  });

  it("only the `}` that closes a template part goes back to the template", () => {
    expect(texts("`${a)b}`x")).toEqual(["(", "a", ")", "b", "}"]);
    expect(texts("`${a]b}`x")).toEqual(["(", "a", "]", "b", "}"]);
  });

  it("a `/` that is no comment opening divides or starts a regex, and a lone `/*` or `//` opens a comment", () => {
    expect(texts("a /x")).toEqual(["a", "/", "x"]);
    expect(texts("a /* b")).toEqual(["a"]);
    expect(texts("a // b")).toEqual(["a"]);
    expect(texts("a /")).toEqual(["a", "/"]);
  });

  it("a line comment keeps the break after it: the next line is read", () => {
    expect(texts("a // c\nb")).toEqual(["a", "b"]);
    expect(texts("a /* c */b")).toEqual(["a", "b"]);
  });
});

describe("tokensOf: a regex class", () => {
  it("a slash in a class does not close the regex, and a `]` ends the class", () => {
    expect(texts("= /[//]/ z")).toEqual(["=", "/", "z"]);
    expect(texts("= /[a/]b/ z")).toEqual(["=", "/", "z"]);
    expect(texts("= /[]/ z")).toEqual(["=", "/", "z"]);
  });
});

describe("closeOf", () => {
  const at = (source: string, open: number): number => closeOf(tokensOf(source), open);

  it("finds the bracket that closes the opening one, across nesting and bracket kinds", () => {
    // ( a ( b ) [ c ] ) d
    expect(at("(a(b)[c]) d", 0)).toBe(8);
    expect(at("(a(b)[c]) d", 2)).toBe(4);
    expect(at("{ [ ( ) ] }", 0)).toBe(5);
    expect(at("{ [ ( ) ] }", 1)).toBe(4);
  });

  it("a token that is no bracket at the start is not closed by anything before the real close", () => {
    expect(at("a ( b ) c", 1)).toBe(3);
  });

  it("an opening with no close gives the last token", () => {
    expect(at("( a ( b )", 0)).toBe(4);
    expect(at("( a", 0)).toBe(1);
  });

  it("each closing kind closes", () => {
    expect(at("[ a ]", 0)).toBe(2);
    expect(at("{ a }", 0)).toBe(2);
    expect(at("( a )", 0)).toBe(2);
  });
});
