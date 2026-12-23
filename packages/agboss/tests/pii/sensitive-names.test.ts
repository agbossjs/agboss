/**
 * #1763 — the walk by names against texts written to get past it: a key given twice, a name in another Unicode form, and
 * a text made to be slow to read.
 */
import { describe, expect, it } from "vitest";
import { Text } from "../../src/dto/index.js";
import { displayMask } from "../../src/dto/redact.js";
import { PiiAction } from "../../src/pii/index.js";
import {
  HIDDEN_TEXT,
  hiddenByName,
  holdsNamed,
  sensitiveNamesOf,
} from "../../src/pii/sensitive-names.js";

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

describe("#1763: a key whose escapes are escaped", () => {
  /** `card` as a key with its first letter escaped, the escape's own backslash escaped `times` times over. */
  const keyOf = (times: number): string => `\\u005c${"u005c".repeat(times - 1)}u0063ard`;
  /** `text` as the JSON text of a JSON text, `times` times. */
  const wrapped = (text: string, times: number): string => {
    let shown = text;
    for (let time = 0; time < times; time += 1) shown = JSON.stringify(shown);
    return shown;
  };

  it.each([1, 2, 3])("%i times: hidden nested, in a duplicate key, cut and in prose", (times) => {
    const key = keyOf(times);
    for (const levels of [0, 1, 2, 3])
      for (const text of [
        `{"${key}":"${CARD}"}`,
        `{"a":"{\\"${key}\\":\\"${CARD}\\"}"}`,
        `{"a":"{\\"${key}\\":\\"${CARD}\\"}","a":null}`,
        `{"${key}":"${CARD}","${key}":null}`,
        `{"${key}":"${CARD}`,
        `Result: {"${key}":"${CARD}"}`,
      ]) {
        const value = wrapped(text, levels);
        expect(hidden(value)).not.toContain(CARD);
        expect(hidden({ payload: value })).not.toContain(CARD);
        expect(holdsNamed(names, value)).toBe(true);
      }
  });

  it.each(["\\x63ard", "\\u{63}ard"])("written %s: hidden", (key) => {
    expect(hidden(`${key}: ${CARD}`)).not.toContain(CARD);
  });

  it.each([
    ["non-ASCII text escaped once", String.raw`{"note":"\u043f\u0440\u0438\u0432\u0435\u0442"}`],
    ["the same inside a JSON text", String.raw`"{\"note\":\"\\u043f\\u0440\"}"`],
    ["a path with \\u and \\x", String.raw`C:\users\xampp`],
  ])("%s stays as it is written", (_, text) => {
    expect(hiddenByName(names, text, displayMask)).toBe(text);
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
    expect(sensitiveNamesOf([ComposedDto, DecomposedDto]).size).toBe(1);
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
    ["quotes", '"'.repeat(LENGTH)],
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

    expect(hiddenByName(new Map(), text, displayMask)).toBe(text);
    expect(holdsNamed(new Map(), text)).toBe(false);
  });
});
