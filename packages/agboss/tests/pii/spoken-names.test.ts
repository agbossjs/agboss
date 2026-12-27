/** #1763 — a field's name in a text: whole words in every spelling, never a part of another word. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { namedIn, nameKeyOf } from "../../src/pii/spoken-names.js";

describe("#1763: a name in a text", () => {
  const spellings = [
    "cardNumber",
    "CardNumber",
    "cardnumber",
    "card_number",
    "CARD_NUMBER",
    "card-number",
    "card\u2011number",
    "card number",
    "Card  Number",
    "card\nnumber",
  ];

  it.each(["cardNumber", "CardNumber", "card_number", "card-number", "CARD_NUMBER"])(
    "declared %s: found in every spelling, with or without a sign before the value",
    (declared) => {
      const isNamed = namedIn([declared]);
      for (const spelled of spellings)
        for (const text of [
          `${spelled} 4111`,
          `${spelled}: 4111`,
          `refused (${spelled}=4111)`,
          `the ${spelled} was refused`,
          `${spelled}4111`,
          `_${spelled}`,
          `{"${spelled}":"41`,
          spelled,
        ])
          expect([text, isNamed(text)]).toEqual([text, true]);
    },
  );

  it.each([
    ["id", "it did, valid and hidden, a video"],
    ["id", "the executionId, user_id and kid"],
    ["name", "rename it, the filename, names, nameless, name_of"],
    ["text", "the context and textual"],
    ["cardNumber", "a card, its number"],
    ["cardNumber", "cardNumbers and discardNumber: 4"],
    ["pin", "spin the pint, a pin_code"],
  ])("%s is no part of another word: %s", (name, text) => {
    expect(namedIn([name])(text)).toBe(false);
  });

  it.each([
    ["an escaped line break", String.raw`a\npin 1234`],
    ["an escaped tab", String.raw`a\tpin 1234`],
    ["a URL", "q=%22pin%22%3A1234"],
    ["a space in a URL", "card%20pin=1234"],
    ["a colour of a terminal", "\u001B[31mpin\u001B[0m 1234"],
  ])("after %s it begins a word", (_, text) => {
    expect(namedIn(["pin"])(text)).toBe(true);
  });

  it("a path whose folder begins with an escape's letter still names it", () => {
    expect(namedIn(["name"])(String.raw`C:\name`)).toBe(true);
  });

  it.each([
    ["userID", "user id 7"],
    ["IBANCode", "iban_code DE1"],
    ["address2", "address 2: x"],
    ["номерКарты", "Номер карты 4111"],
    ["$card", "card 4111"],
  ])("%s is made of words: %s", (name, text) => {
    expect(namedIn([name])(text)).toBe(true);
  });

  it.each([
    ["番号", "私の番号は4111"],
    ["บัตร", "เลขบัตร4111"],
    ["카드번호", "카드번호는 4111"],
  ])("%s, of a script without spaces, is found inside a text", (name, text) => {
    expect(namedIn([name])(text)).toBe(true);
  });

  it.each([
    ["номерКарты", "номер карты: 4111"],
    ["телефон", "телефона: 4111"],
    ["puhelin", "puhelimen 1, puhelinta = 4111"],
    ["cardNumber", "cardNumbers=4111,4222"],
  ])("%s with an ending, a sign and a value after it is found: %s", (name, text) => {
    expect(namedIn([name])(text)).toBe(true);
  });

  it.each([
    ["name", "names: a, b"],
    ["телефон", "у телефона нет"],
  ])("%s with an ending and no sign, or a short one, is not: %s", (name, text) => {
    expect(namedIn([name])(text)).toBe(false);
  });

  it.each([
    "card.number",
    "card/number",
    "card'number",
    "card\u{1f4b3}number",
    "$card",
    "_",
    "a+b",
  ])("%j, declared with a sign, is found as it is written", (name) => {
    expect(namedIn([name])(`{"${name}":"4111`)).toBe(true);
  });

  it("any declared name is found as it is, and in every spelling of its words", () => {
    // of two letters and more: `aBC` does not tell whether BC is one word
    const word = fc.stringMatching(/^[a-zа-яα-ω]{2,8}$/u);
    const capital = (one: string): string => one.slice(0, 1).toUpperCase() + one.slice(1);
    fc.assert(
      fc.property(fc.string({ minLength: 1, unit: "grapheme" }), (name) => {
        expect(namedIn([name])(name)).toBe(true);
      }),
      { numRuns: 2_000 },
    );
    fc.assert(
      fc.property(fc.array(word, { minLength: 1, maxLength: 4 }), (words) => {
        const [first = "", ...rest] = words;
        const all = [
          first + rest.map(capital).join(""),
          words.map(capital).join(""),
          ...["", "_", "-", " "].flatMap((sign) => [
            words.join(sign),
            words.join(sign).toUpperCase(),
          ]),
        ];
        const [camel = "", , , , snake = "", , kebab = "", , spaced = ""] = all;
        for (const declared of [camel, snake, kebab, spaced])
          for (const spelled of all) expect(namedIn([declared])(spelled)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it.each(["%2522pin%2522", "\\042pin\\042", "=22pin=22", "7pin"])(
    "a digit before it is no part of its word: %s",
    (text) => {
      expect(namedIn(["pin"])(text)).toBe(true);
    },
  );

  it("a name of signs only is found as it is, and nothing else is", () => {
    const isNamed = namedIn(["$_"]);
    expect(isNamed("a $_ b")).toBe(true);
    expect(isNamed("a b")).toBe(false);
    expect(isNamed("a  b")).toBe(false);
  });

  it("splits Lo+Lu, N+L, and M+N, matches %xx hex escapes with letters, and treats 2-word short and 6-letter names as long", () => {
    expect(nameKeyOf("אA")).toBe("אa");
    expect(namedIn(["אA"])("א a")).toBe(true);
    expect(namedIn(["v2beta"])("v2 beta")).toBe(true);
    expect(namedIn(["v2beta"])("v2")).toBe(false);
    expect(namedIn(["e\u03012"])("e\u0301 2")).toBe(true);
    // x + combining acute has no precomposed NFC form, so \p{M} (not \P{M}) splits before the digit
    expect(namedIn(["x\u03012"])("x\u0301 2")).toBe(true);
    // %2f has a digit then a hex letter: kills %[^\da-f]{2}, %[\da-f], and %[\Da-f]{2}
    expect(namedIn(["pin"])("x%2fpin")).toBe(true);
    expect(namedIn(["pin"])("x%zzpin")).toBe(false);
    // 2 words under 6 letters is long; 1 word of exactly 6 letters is long
    expect(namedIn(["aB"])("aBs=1")).toBe(true);
    expect(namedIn(["secret"])("secrets=1")).toBe(true);
    // word matching keeps contiguous runs together (kills removing `+`)
    expect(namedIn(["card"])("c_a_r_d")).toBe(false);
  });

  it("no names: nothing is named", () => {
    expect(namedIn([])("anything")).toBe(false);
  });
});

describe("#1763: the key of a name", () => {
  it("is one for every spelling, and another for another name", () => {
    const keys = ["cardNumber", "card_number", "CARD-NUMBER", "card number"].map(nameKeyOf);
    expect(new Set(keys)).toEqual(new Set(["cardnumber"]));
    expect(nameKeyOf("cardNumbers")).not.toBe("cardnumber");
    expect(nameKeyOf("$")).toBe("$");
    expect(nameKeyOf("e\u0301")).toBe(nameKeyOf("\u00e9"));
  });
});
