/**
 * #1763 — the walk by names against texts written to get past it: a key given twice, a name in another Unicode form, and
 * a text made to be slow to read.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { FileDto } from "../../src/dto/standard/file.js";
import { Text } from "../../src/dto/index.js";
import { recordField } from "../../src/dto/metadata.js";
import { METADATA_KEY } from "../../src/polyfills/symbol-metadata.js";
import { Tool } from "../../src/components/decorators.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { displayMask } from "../../src/dto/redact.js";
import { PiiAction } from "../../src/pii/index.js";
import {
  HIDDEN_TEXT,
  hiddenByName,
  holdsNamed,
  recordNamesOf,
  sensitiveNamesOf,
  toolDtoMapOf,
  toolDtosOf,
  type SensitiveNames,
} from "../../src/pii/sensitive-names.js";
import { MAX_LEVELS } from "../../src/pii/text-reading.js";
import { namedIn, nameKeyOf } from "../../src/pii/spoken-names.js";

const CARD = "4111-1111-1111-1111";
const COMPOSED = "numéro".normalize("NFC");
const DECOMPOSED = COMPOSED.normalize("NFD");

class CardDto {
  @Text({ prompt: "the card", sensitive: PiiAction.mask() })
  card!: string;
}
class ComposedDto {
  @Text({ prompt: "the number", sensitive: PiiAction.mask() })
  [COMPOSED]!: string;
}
class DecomposedDto {
  @Text({ prompt: "the number", sensitive: PiiAction.mask() })
  [DECOMPOSED]!: string;
}

const names = sensitiveNamesOf([CardDto]);
const hidden = (value: unknown, of = names): string =>
  JSON.stringify(hiddenByName(of, value, displayMask));

describe("#1763: a JSON text with a key given twice", () => {
  it.each([
    ["the last one null", `{"card":"${CARD}","card":null}`],
    ["the last one missing below", `{"order":{"card":"${CARD}"},"order":{}}`],
    ["the first inside a JSON text", `{"a":"{\\"card\\":\\"${CARD}\\"}","a":1}`],
    ["one of them escaped", `{"\\u0063ard":"${CARD}","card":null}`],
  ])("%s: the value that parsing drops is not shown, and an error may quote it", (_, text) => {
    expect(hidden(text)).not.toContain(CARD);
    expect(hidden({ payload: text })).not.toContain(CARD);
    expect(holdsNamed(names, text)).toBe(true);
  });
});

/** `text` as the JSON text of a JSON text, `times` times. */
const wrapped = (text: string, times: number): string => {
  let shown = text;
  for (let time = 0; time < times; time += 1) shown = JSON.stringify(shown);
  return shown;
};

/** The texts in which `key`, as it is written, names the card's number. */
function textsWith(key: string): readonly string[] {
  const own = `{"${key}":"${CARD}"}`;
  const inner = JSON.stringify(own);
  return [
    own,
    `{"a":${inner}}`,
    `{"a":${inner},"a":null}`,
    `{"${key}":"${CARD}","${key}":null}`,
    own.slice(0, -2),
    `Result: ${own}`,
    `Result: ${inner}`,
    `Result: {"${key}":"${CARD}","${key}":null}`,
  ];
}

/** `key` put into the text of a JSON text as it is written: its escapes are read one level further out. */
const spliced = (key: string): readonly string[] => [
  `{"a":"{\\"${key}\\":\\"${CARD}\\"}"}`,
  `{"a":"{\\"${key}\\":\\"${CARD}\\"}","a":null}`,
];

const expectNowhere = (texts: readonly string[], of: SensitiveNames = names): void => {
  for (const levels of [0, 1, 2, 3])
    for (const text of texts) {
      const value = wrapped(text, levels);
      expect(hidden(value, of)).not.toContain(CARD);
      expect(hidden({ payload: value }, of)).not.toContain(CARD);
      expect(holdsNamed(of, value)).toBe(true);
    }
};

const codeOf = (letter: string): string => letter.charCodeAt(0).toString(16).padStart(4, "0");

/** Any spelling of `name`: each round writes some of the characters it is given as escapes, the last round's among them. */
const spelledArb = (name: string): fc.Arbitrary<string> =>
  fc
    .array(fc.array(fc.integer({ min: 0, max: 5 }), { minLength: 40, maxLength: 40 }), {
      maxLength: 4,
    })
    .map((rounds) =>
      rounds.reduce(
        (shown, picks) =>
          Array.from(shown)
            .map((letter, at) => (picks[at % 40] === 0 ? `\\u${codeOf(letter)}` : letter))
            .join(""),
        name,
      ),
    );

describe("#1763: a key written in escapes", () => {
  it.each([
    ["an escaped backslash", String.raw`\u005cu0063ard`],
    ["it escaped again", String.raw`\u005cu005cu0063ard`],
    ["and again", String.raw`\u005cu005cu005cu0063ard`],
    ["a letter that is a part of the next escape", String.raw`\\\u00750063ard`],
    ["the same with one backslash", String.raw`\u005c\u00750063ard`],
    ["a digit that is a part of the next escape", String.raw`\\u\u0030063ard`],
    ["JavaScript's", String.raw`\\u{63}ard`],
    ["a byte", String.raw`\\x63ard`],
    ["Python's", String.raw`\\U00000063ard`],
  ])("%s: hidden nested, in a duplicate key, cut and in prose", (_, key) => {
    expectNowhere([...textsWith(key), ...spliced(key)]);
  });

  it.each([String.raw`\x63ard`, String.raw`\u{63}ard`, String.raw`\U00000063ard`])(
    "%s in prose: hidden",
    (key) => {
      expect(hidden(`${key}: ${CARD}`)).not.toContain(CARD);
    },
  );

  it.each(["card", "card-no", "card_2", "номер", "$card"])(
    "%s in any nesting of escapes: hidden nested, in a duplicate key, cut and in prose",
    (name) => {
      const of: SensitiveNames = {
        actions: new Map([[nameKeyOf(name), PiiAction.mask()]]),
        isNamedIn: namedIn([name]),
      };
      fc.assert(
        fc.property(spelledArb(name), (key) => {
          expectNowhere(textsWith(key), of);
        }),
        { numRuns: 300 },
      );
    },
  );

  it.each([
    ["non-ASCII text escaped once", String.raw`{"note":"\u043f\u0440\u0438"}`],
    ["the same inside a JSON text", String.raw`"{\"note\":\"\\u043f\\u0440\"}"`],
    ["the same twice inside", wrapped(String.raw`{"note":"\u05d0"}`, 2)],
    ["quotes escaped for HTML", String.raw`{"note":"it\u0027s \u0022ok\u0022 \u003c"}`],
    ["the same after a prefix", String.raw`Result: {"note":"it\u0027s \u043f"}`],
    ["a number past what is exact", '{ "order": 12345678901234567890, "m": 1.0 }'],
    ["a path with a backslash before u and x", String.raw`C:\users\xampp and C:\\users`],
    ["a repeated key at two places", '{"a":{"note":1},"b":[{"note":2}]}'],
  ])("%s stays as it is written, and holds nothing", (_, text) => {
    expect(hiddenByName(names, text, displayMask)).toBe(text);
    expect(holdsNamed(names, text)).toBe(false);
  });
});

describe("#1763: a name in another Unicode form", () => {
  it.each([
    ["composed", ComposedDto],
    ["decomposed", DecomposedDto],
  ])("declared %s: found in both forms, as a key and in a text", (_, dto) => {
    const of = sensitiveNamesOf([dto]);
    for (const key of [COMPOSED, DECOMPOSED])
      for (const value of [{ [key]: CARD }, JSON.stringify({ [key]: CARD }), `${key}: ${CARD}`]) {
        expect(hidden(value, of)).not.toContain(CARD);
        expect(holdsNamed(of, value)).toBe(true);
      }
  });

  it("two DTOs that write one name in two forms mask one name", () => {
    expect(sensitiveNamesOf([ComposedDto, DecomposedDto]).actions.size).toBe(1);
  });
});

describe("#1763: a text made to be slow", () => {
  // no clock is read (#523): a quadratic read of a text this long takes minutes, so the test's own timeout ends it
  const LENGTH = 500_000;

  it.each([
    ["a run of backslashes", "\\".repeat(LENGTH)],
    ["runs of backslashes before what is no escape", "\\\\\\u00".repeat(LENGTH / 6)],
    ["white space before no JSON", `${" ".repeat(LENGTH)}x`],
    ["open brackets", "[".repeat(LENGTH)],
    ["escaped quotes in a JSON text", JSON.stringify('\\"'.repeat(LENGTH / 4))],
    ["spaces between keys", `{"a"${" ".repeat(LENGTH)}:1}`],
    ["quotes", '"'.repeat(LENGTH)],
    ["underscores", "_".repeat(LENGTH)],
    ["a name's first word and spaces", `card${" ".repeat(LENGTH)}`.repeat(2)],
  ])("%s: read in linear time", (_, text) => {
    expect(hiddenByName(names, text, displayMask)).toBeTypeOf("string");
    expect(holdsNamed(names, text)).toBeTypeOf("boolean");
  });

  it("a text longer than what is read is hidden whole, and an error may quote it", () => {
    const text = "x".repeat(2_000_000);

    expect(hiddenByName(names, text, displayMask)).toBe(HIDDEN_TEXT);
    expect(holdsNamed(names, text)).toBe(true);
  });

  it("with no sensitive field declared the longest text stays as it is", () => {
    const text = "x".repeat(2_000_000);

    expect(hiddenByName(sensitiveNamesOf([]), text, displayMask)).toBe(text);
    expect(holdsNamed(sensitiveNamesOf([]), text)).toBe(false);
  });

  it("covers toolDtosOf, caching, FileDto exclusion, cyclic DTOs, summary-only walks, and depth/level bounds", () => {
    class ToolIn {
      @Text()
      q!: string;
    }
    class ToolOut {
      @Text({ sensitive: PiiAction.mask() })
      card!: string;
    }
    @Tool({
      name: "my-tool",
      description: "d",
      input: ToolIn,
      output: ToolOut,
      effect: "at-least-once",
      reason: "test",
    })
    class MyTool {
      execute(): Promise<ToolOut> {
        return Promise.resolve({ card: "" });
      }
    }
    class NotATool {
      readonly marker = "not-tool";
    }
    const graph = {
      nodes: new Map([
        ["t", { declaration: { kind: ComponentKind.WorkflowStart, options: { tools: [MyTool] } } }],
        ["a1", { declaration: { kind: ComponentKind.Agent, options: {} } }],
        [
          "a2",
          { declaration: { kind: ComponentKind.Agent, options: { tools: [NotATool, MyTool] } } },
        ],
      ]),
      dtos: new Map(),
    };
    expect(toolDtosOf(graph as never)).toEqual([ToolIn, ToolOut]);
    const map1 = toolDtoMapOf(graph as never);
    expect(toolDtoMapOf(graph as never)).toBe(map1);
    const rn1 = recordNamesOf({ graph: graph as never });
    expect(recordNamesOf({ graph: graph as never })).toBe(rn1);
    const ctx = { tenantContext: CardDto, executionContext: ToolIn } as never;
    const rn2 = recordNamesOf({ graph: graph as never, contexts: ctx });
    expect(recordNamesOf({ graph: graph as never, contexts: ctx })).toBe(rn2);
    expect(rn2).not.toBe(rn1);

    // spoken starts empty
    expect(sensitiveNamesOf([ToolIn]).isNamedIn("Stryker was here")).toBe(false);
    // FileDto is skipped even though it has a sensitive field
    expect(sensitiveNamesOf([FileDto]).actions.size).toBe(0);
    // cyclic DTO does not overflow
    class CyclicDto {
      @Text({ sensitive: PiiAction.mask() })
      card!: string;
      next?: CyclicDto;
    }
    const cyclicMeta = Reflect.get(CyclicDto, METADATA_KEY) as DecoratorMetadataObject | undefined;
    if (cyclicMeta !== undefined)
      recordField(cyclicMeta, {
        name: "next",
        kind: "nested",
        optional: true,
        settings: {},
        element: { kind: "dto", dto: CyclicDto },
        isPrivate: false,
      });
    expect(sensitiveNamesOf([CyclicDto]).actions.has("card")).toBe(true);

    // raw argument passed to mask for non-string value is JSON stringified
    let seenRaw: unknown;
    hiddenByName(names, { card: 4111 }, (_a, _l, raw) => {
      seenRaw = raw;
      return "X";
    });
    expect(seenRaw).toBe("4111");

    // summaryOf runs even when actions is empty
    const summarized = hiddenByName(sensitiveNamesOf([]), { big: "hello" }, displayMask, (name) =>
      name === "big" ? () => "SUM" : undefined,
    );
    expect(summarized).toEqual({ big: "SUM" });

    // JSON-in-JSON text depth exceeds MAX_NESTED_TEXTS (8)
    let deepJson = '{"note":"x"}';
    for (let i = 0; i < 9; i += 1) deepJson = JSON.stringify({ w: deepJson });
    expect(hiddenByName(names, deepJson, displayMask)).toContain(HIDDEN_TEXT);
    expect(holdsNamed(names, deepJson)).toBe(true);

    // MAX_LEVELS boundary for hiddenByName and holdsNamed (object and array)
    const wrap = (leaf: unknown, levels: number): unknown => {
      let cur = leaf;
      for (let i = 0; i < levels; i += 1) cur = { a: cur };
      return cur;
    };
    const atLimit = wrap({ leaf: "ok" }, MAX_LEVELS);
    const beforeLimit = wrap({ leaf: "ok" }, MAX_LEVELS - 1);
    expect(JSON.stringify(hiddenByName(names, atLimit, displayMask))).toContain(HIDDEN_TEXT);
    expect(JSON.stringify(hiddenByName(names, beforeLimit, displayMask))).not.toContain(
      HIDDEN_TEXT,
    );
    expect(holdsNamed(names, atLimit)).toBe(true);
    expect(holdsNamed(names, beforeLimit)).toBe(false);
    const arrAtLimit = Array.from({ length: MAX_LEVELS }).reduce<unknown>((acc) => [acc], {
      leaf: "ok",
    });
    expect(holdsNamed(names, arrAtLimit)).toBe(true);

    // null and undefined under sensitive key hold nothing
    expect(holdsNamed(names, { card: null })).toBe(false);
    expect(holdsNamed(names, { card: undefined })).toBe(false);
    // array index "0" is not treated as a sensitive field named "0"
    class ZeroDto {
      @Text({ sensitive: PiiAction.mask() })
      "0"!: string;
    }
    expect(holdsNamed(sensitiveNamesOf([ZeroDto]), ["safe"])).toBe(false);
  });
});
