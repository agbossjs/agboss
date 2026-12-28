/** Behavior tests covering edge cases across `src/pii/{sensitive-shapes,sensitive-text,text-reading,written-text}.ts`. */
import { beforeEach, describe, expect, it } from "vitest";
import { Integer, List, Text } from "../../src/dto/index.js";
import { FileDto } from "../../src/dto/standard/file.js";
import { PiiAction } from "../../src/index.js";
import { SensitiveShapes } from "../../src/pii/sensitive-shapes.js";
import { textHiderOf } from "../../src/pii/sensitive-text.js";
import { hasDroppedKey, MAX_LEVELS, readText } from "../../src/pii/text-reading.js";
import {
  namedPlacesOf,
  openWrittenAt,
  placeOf,
  placesOf,
  readingsOf,
} from "../../src/pii/written-text.js";
import { addField } from "../dto/fixtures-cycles.js";

class TwoRequiredDto {
  @Text({ prompt: "first" })
  first!: string;

  @Text({ prompt: "second" })
  second!: string;

  @Integer({ prompt: "secret number", optional: true, sensitive: PiiAction.mask() })
  secret?: number;
}

class PartialMaskDto {
  @Text({ prompt: "code", sensitive: PiiAction.mask({ keepLast: 2 }) })
  code!: string;
}

class PlainOnlyDto {
  @Text({ prompt: "label" })
  label!: string;
}

class CyclicNodeDto {
  @Integer({ prompt: "pin", sensitive: PiiAction.mask() })
  pin!: number;

  children?: CyclicNodeDto[];
}
addField(CyclicNodeDto, "children", List(CyclicNodeDto, { prompt: "children", optional: true }));

class OtherToolDto {
  @Integer({ prompt: "refund", sensitive: PiiAction.mask() })
  refund!: number;
}

class ToolInputDto {
  @Integer({ prompt: "secret", sensitive: PiiAction.mask() })
  secret!: number;
}

class PlainToolDto {
  @Integer({ prompt: "secret" })
  secret!: number;
}

describe("SensitiveShapes edge cases", () => {
  let shapes: SensitiveShapes;
  beforeEach(() => {
    shapes = new SensitiveShapes({
      dtos: [TwoRequiredDto, PartialMaskDto, PlainOnlyDto, CyclicNodeDto, FileDto],
      toolInputs: [
        ["secret-tool", ToolInputDto],
        ["other-tool", OtherToolDto],
      ],
    });
  });

  it("masks a value that ends with '>' when it does not start with the label", () => {
    expect(shapes.hiddenIn({ first: "a", second: "b", secret: "foo>" })).toEqual({
      first: "a",
      second: "b",
      secret: "<secret>",
    });
  });

  it("does not treat FileDto as a shape whose inline field is masked", () => {
    const file = { mediaType: "text/plain", inline: "YWJj" };
    expect(shapes.hiddenIn(file)).toBe(file);
    // FileDto is skipped in collect() so "inline" is not added to text-hider sensitive names
    const fileOnly = new SensitiveShapes({ dtos: [FileDto] });
    expect(fileOnly.hiddenIn('x "inline": "secret"')).toBe('x "inline": "secret"');
  });

  it("returns plain objects unchanged when a registered DTO has no sensitive fields", () => {
    const plain = { label: "hello" };
    expect(shapes.hiddenIn(plain)).toBe(plain);
  });

  it("handles cyclic DTOs without overflowing", () => {
    expect(shapes.hiddenIn({ pin: 1234, children: [{ pin: 5678 }] })).toEqual({
      pin: "<pin>",
      children: [{ pin: "<pin>" }],
    });
  });

  it("requires every required field before matching a plain object", () => {
    const incomplete = { first: "a", secret: 42 };
    expect(shapes.hiddenIn(incomplete)).toBe(incomplete);
  });

  it("matches each tool only against its own sensitive input DTOs", () => {
    expect(shapes.argumentsOf("secret-tool", { secret: 1, refund: 2 })).toEqual({
      secret: "<secret>",
      refund: 2,
    });
  });

  it("ignores tool inputs that declare no sensitive fields when matching by shape", () => {
    const withPlainTool = new SensitiveShapes({
      dtos: [TwoRequiredDto],
      toolInputs: [["plain-tool", PlainToolDto]],
    });
    // Missing required fields of TwoRequiredDto so #own will not match; only #called's key-only match masks secret
    expect(withPlainTool.argumentsOf("plain-tool", { secret: 9 })).toEqual({
      secret: "<secret>",
    });
  });

  it("retains dtos and toolInputs from both sides in with()", () => {
    const empty = new SensitiveShapes({ dtos: [] });
    const left = shapes.with(empty);
    expect(left.hiddenIn({ first: "a", second: "b", secret: 5 })).toEqual({
      first: "a",
      second: "b",
      secret: "<secret>",
    });
    expect(left.argumentsOf("secret-tool", { secret: 5, extra: 1 })).toEqual({
      secret: "<secret>",
      extra: 1,
    });
    const right = empty.with(shapes);
    expect(right.argumentsOf("secret-tool", { secret: 5, extra: 1 })).toEqual({
      secret: "<secret>",
      extra: 1,
    });
  });

  it("only treats args and input fields as tool call arguments", () => {
    const call = { tool: "secret-tool", extra: { secret: 1, other: 2 } };
    expect(shapes.hiddenIn(call)).toBe(call);
  });

  it("returns non-plain tool arguments as they are", () => {
    expect(shapes.argumentsOf("secret-tool", "raw")).toBe("raw");
    expect(shapes.argumentsOf("secret-tool", null)).toBeNull();
    class NonPlainArgs {
      secret = 9;
    }
    const instance = new NonPlainArgs();
    expect(shapes.argumentsOf("secret-tool", instance)).toBe(instance);
    expect(instance.secret).toBe(9);
  });

  it("parses JSON objects and arrays with or without leading whitespace, and leaves non-object JSON strings to text hiding", () => {
    expect(shapes.hiddenIn('{ "first": "a", "second": "b", "secret": 7 }')).toBe(
      '{"first":"a","second":"b","secret":"<secret>"}',
    );
    expect(shapes.hiddenIn('  { "first": "a", "second": "b", "secret": 7 }')).toBe(
      '{"first":"a","second":"b","secret":"<secret>"}',
    );
    const wrapped = '" { \\"first\\": \\"a\\", \\"second\\": \\"b\\", \\"secret\\": 7 }"';
    expect(shapes.hiddenIn(wrapped)).toBe(
      '" { \\"first\\": \\"a\\", \\"second\\": \\"b\\", \\"secret\\": \\"<secret>\\" }"',
    );
  });
});

describe("textHiderOf edge cases", () => {
  it("escapes regex metacharacters in field names", () => {
    const hide = textHiderOf(new Map([["a.b", () => "<ab>"]]));
    expect(hide('{"aXb": 1, "a.b": 2}')).toBe('{"aXb": 1, "a.b": "<ab>"}');
  });

  it("returns input unchanged when no sensitive names are registered", () => {
    const hide = textHiderOf(new Map());
    expect(hide('{"": "secret"}')).toBe('{"": "secret"}');
  });

  it("passes an empty string for bracketed values and the sliced value for quoted values", () => {
    const seen: string[] = [];
    const hide = textHiderOf(
      new Map([
        [
          "account",
          (value) => {
            seen.push(value);
            return "<account>";
          },
        ],
      ]),
    );
    expect(hide('pre {"account": [1, 2]} post')).toBe('pre {"account": "<account>"} post');
    expect(hide('pre {"account": "val"} post')).toBe('pre {"account": "<account>"} post');
    expect(seen).toEqual(["", "val"]);
  });

  it("closes a cut-off top-level quoted value but not an escaped nested one", () => {
    const hide = textHiderOf(new Map([["account", () => "<account>"]]));
    expect(hide('x {"account": "secret')).toBe('x {"account": "<account>"');
    expect(hide(String.raw`x {\"account\": \"secret`)).toBe(
      String.raw`x {\"account\": \"<account>`,
    );
  });

  it("stops a cut-off bracketed value at the enclosing string's closing quote", () => {
    const hide = textHiderOf(new Map([["account", () => "<account>"]]));
    const cut = JSON.stringify({ r: '{"account": [1', next: "kept" });
    expect(hide(`x ${cut}`)).toBe(String.raw`x {"r":"{\"account\": \"<account>\"","next":"kept"}`);
  });
});

describe("text-reading edge cases", () => {
  const noName = () => false;

  it("handles strings containing escaped quotes and brackets when measuring nesting depth", () => {
    const deepText = `"x\\nabc${"[".repeat(MAX_LEVELS + 1)}"`;
    expect(readText(noName, `[${deepText}]`, 0)).toEqual({
      value: [`x\nabc${"[".repeat(MAX_LEVELS + 1)}`],
    });
  });

  it("counts both [] and {} nesting accurately up to MAX_LEVELS and rejects deeper inputs", () => {
    const exactArray = `${"[".repeat(MAX_LEVELS)}${"]".repeat(MAX_LEVELS)}`;
    expect(readText(noName, exactArray, 0)).toHaveProperty("value");

    const exactObject = `${'{"a":'.repeat(MAX_LEVELS)}1${"}".repeat(MAX_LEVELS)}`;
    expect(readText(noName, exactObject, 0)).toHaveProperty("value");

    const tooDeepObject = `${'{"a":'.repeat(MAX_LEVELS + 1)}1${"}".repeat(MAX_LEVELS + 1)}`;
    expect(readText(noName, tooDeepObject, 0)).toBe(true);

    const siblingArrays = `${"[".repeat(MAX_LEVELS)}${"]".repeat(MAX_LEVELS)}[1]`;
    expect(readText(noName, siblingArrays, 0)).toBe(false);
    const closedArrays = `[${"[".repeat(MAX_LEVELS - 1)}${"]".repeat(MAX_LEVELS - 1)},${"[".repeat(MAX_LEVELS - 1)}${"]".repeat(MAX_LEVELS - 1)}]`;
    expect(readText(noName, closedArrays, 0)).toHaveProperty("value");

    const closedObjects = `[${'{"a":'.repeat(MAX_LEVELS - 1)}1${"}".repeat(MAX_LEVELS - 1)},${'{"a":'.repeat(MAX_LEVELS - 1)}1${"}".repeat(MAX_LEVELS - 1)}]`;
    expect(readText(noName, closedObjects, 0)).toHaveProperty("value");

    const stringsAtBoundary = `${"[".repeat(MAX_LEVELS - 1)}["a","b","c"]${"]".repeat(MAX_LEVELS - 1)}`;
    expect(readText(noName, stringsAtBoundary, 0)).toHaveProperty("value");
  });

  it("counts keys accurately when string values contain escaped quotes and colons", () => {
    const text = '{"a":"x\\nbc","b":1}';
    expect(hasDroppedKey(text, JSON.parse(text) as unknown)).toBe(false);
  });

  it("distinguishes valid double-escaped hex/unicode escapes from shorter sequences", () => {
    expect(readText(noName, String.raw`\\u1xyz`, 0)).toBe(false);
    expect(readText(noName, String.raw`\\x1xyz`, 0)).toBe(false);
    expect(readText(noName, String.raw`\\x41`, 0)).toBe(true);
    // \x20 decodes to space (non-word), so only isEscapedTwice catches it
    expect(readText(noName, String.raw`\\x20`, 0)).toBe(true);
  });

  it("accepts text at MAX_TEXT_LENGTH and rejects one character longer", () => {
    expect(readText(noName, "a".repeat(1_048_576), 0)).toBe(false);
    expect(readText(noName, "a".repeat(1_048_577), 0)).toBe(true);
  });

  it("rejects data-like text at MAX_NESTED_TEXTS depth and allows one level shallower", () => {
    expect(readText(noName, '{"a":1}', 7)).toEqual({ value: { a: 1 } });
    expect(readText(noName, '{"a":1}', 8)).toBe(true);
    // A non-data-like string with a brace/bracket later in the text is not rejected as nested or too deep JSON
    expect(readText(noName, 'x {"a":1}', 8)).toBe(false);
    expect(readText(noName, `x ${"[".repeat(MAX_LEVELS + 1)}`, 0)).toBe(false);
  });
});

describe("written-text edge cases", () => {
  it("decodes r, b, f, and v control escapes", () => {
    const readings = [...readingsOf(String.raw`\r\b\f\v`)];
    expect(readings[1]?.text).toBe("\r\b\f\v");
  });

  it("detects open escapes only at the end of an open text", () => {
    expect([...readingsOf(String.raw`\u12ok`, true)]).toHaveLength(1);
    expect([...readingsOf(String.raw`abc\x`, true)][1]).toMatchObject({ text: "abc", isCut: true });
    expect([...readingsOf(String.raw`abc\x4`, true)][1]).toMatchObject({
      text: "abc",
      isCut: true,
    });
    expect([...readingsOf(String.raw`\u12`, true)][1]).toMatchObject({ text: "", isCut: true });
    expect([...readingsOf(String.raw`\u12`)]).toHaveLength(1);
    expect([...readingsOf(String.raw`a\n`, true)][1]).toMatchObject({ text: "a\n", isCut: false });
  });

  it("stops unescaping at DEEPEST and skips work when there are no backslashes", () => {
    expect([...readingsOf("plain")]).toHaveLength(1);
    const nested = "\\".repeat(512);
    const readings = [...readingsOf(nested)];
    expect(readings.at(-1)?.depth).toBe(8);
  });

  it("omits written metadata for unescaped spans and keeps the first depth for duplicate ranges", () => {
    const plain = "hi bob";
    const [first] = [...readingsOf(plain)];
    expect(first).toBeDefined();
    if (first === undefined) return;
    expect(placeOf(plain, first, 3, 6)).toEqual({ start: 3, end: 6 });

    const escaped = String.raw`\u0061\\n`;
    expect(placesOf(escaped, readingsOf(escaped), "a")).toEqual([
      { start: 0, end: 6, written: { value: "a", depth: 1 } },
    ]);
  });

  it("folds case and whitespace without collapsing unrelated characters or corrupting İ positions", () => {
    expect(namedPlacesOf(" hello", [...readingsOf(" hello")], "HELLO")).toEqual([
      { start: 1, end: 6 },
    ]);
    expect(namedPlacesOf("a b", [...readingsOf("a b")], "A B")).toEqual([{ start: 0, end: 3 }]);
    expect(namedPlacesOf("ab", [...readingsOf("ab")], "A B")).toEqual([]);
    expect(namedPlacesOf("ı", [...readingsOf("ı")], "I")).toEqual([]);
    // uppercase "A" misses exact placesOf and enters folded(), where İ stays 1 char
    expect(namedPlacesOf("İa", [...readingsOf("İa")], "A")).toEqual([{ start: 1, end: 2 }]);
  });

  it("returns exact matches only, handles empty readings and whitespace-only names", () => {
    expect(namedPlacesOf("hi bob BOB", [...readingsOf("hi bob BOB")], "bob")).toEqual([
      { start: 3, end: 6 },
    ]);
    expect(namedPlacesOf("hi", [], "hi")).toEqual([]);
    expect(namedPlacesOf("abc", [...readingsOf("abc")], "   ")).toEqual([]);
  });

  it("reports openWrittenAt accurately for complete values, non-matching suffixes, and partial prefixes", () => {
    expect(openWrittenAt("hello", readingsOf("hello"), "world")).toBe(5);
    expect(openWrittenAt("ab", readingsOf("ab"), "ab")).toBe(2);
    expect(openWrittenAt("xxab", readingsOf("xxab"), "abcd")).toBe(2);
  });
});
