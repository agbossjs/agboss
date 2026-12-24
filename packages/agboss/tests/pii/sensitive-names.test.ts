/**
 * #1763 — the walk by names against texts written to get past it: a key given twice, a name in another Unicode form, and
 * a text made to be slow to read.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Text } from "../../src/dto/index.js";
import { displayMask } from "../../src/dto/redact.js";
import { PiiAction } from "../../src/pii/index.js";
import {
  HIDDEN_TEXT,
  hiddenByName,
  holdsNamed,
  sensitiveNamesOf,
  type SensitiveNames,
} from "../../src/pii/sensitive-names.js";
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
  /** Far more than a linear read needs, far less than a quadratic one of these texts does. */
  const BOUND_MS = 1_000;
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
    const from = performance.now();
    hiddenByName(names, text, displayMask);
    holdsNamed(names, text);

    expect(performance.now() - from).toBeLessThan(BOUND_MS);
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
});
