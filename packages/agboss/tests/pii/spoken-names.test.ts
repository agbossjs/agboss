/** #1763 — a field's name in a text: whole words in every spelling, never a part of another word. */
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
    ["cardNumber", "cardNumbers and discardNumber"],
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
  ])("%s, of a script without spaces, is found inside a text", (name, text) => {
    expect(namedIn([name])(text)).toBe(true);
  });

  it("a name of signs only is found as it is, and nothing else is", () => {
    const isNamed = namedIn(["$_"]);
    expect(isNamed("a $_ b")).toBe(true);
    expect(isNamed("a b")).toBe(false);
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
