/** #1763 — the value of a `sensitive` field, held under its name, hidden in the texts beside it that do not name it. */
import { describe, expect, it } from "vitest";
import { Text } from "../../src/dto/index.js";
import { displayMask } from "../../src/dto/redact.js";
import { PiiAction } from "../../src/pii/index.js";
import {
  ownValuesHidden,
  quotedErrorRecordOf,
  quotedValuesHidden,
  rememberQuoted,
  shownEntriesOf,
  shownErrorOf,
} from "../../src/pii/known-records.js";
import { knownValuesOf } from "../../src/pii/known-values.js";
import {
  HIDDEN_TEXT,
  hiddenByName,
  holdsNamed,
  sensitiveNamesOf,
} from "../../src/pii/sensitive-names.js";
import { parsedJson } from "../../src/pii/parsed-json.js";

const CARD = "4111-1111-1111-1111";
class CardDto {
  @Text({ prompt: "the card", sensitive: PiiAction.mask() })
  cardNumber!: string;
}
const names = sensitiveNamesOf([CardDto]);
const hidden = (held: unknown, text: unknown): unknown =>
  knownValuesOf(names, held)(displayMask, text);

describe("#1763: a known value", () => {
  it.each([
    ["in the data", { cardNumber: CARD }],
    ["below, in a list", [{ order: [{ cardNumber: CARD }] }]],
    ["in a JSON text", { body: JSON.stringify({ cardNumber: CARD }) }],
    ["below the field", { cardNumber: { full: CARD } }],
  ])("held %s: hidden in a refusal, in a JSON text and in a list", (_, held) => {
    expect(hidden(held, `refused ${CARD}.`)).toBe("refused <card-number>.");
    expect(hidden(held, { notes: [`{"n":"${CARD}"}`] })).toEqual({
      notes: ['{"n":"<card-number>"}'],
    });
  });

  it("a number is hidden as a text and as a number", () => {
    const held = { cardNumber: 41111111 };
    expect(hidden(held, { a: 41111111, b: "41111111", c: 7 })).toEqual({
      a: "<card-number>",
      b: "<card-number>",
      c: 7,
    });
  });

  it("with quotes in it is hidden where a JSON text escapes them", () => {
    const value = 'the "gold" card';
    expect(hidden({ cardNumber: value }, JSON.stringify({ n: value }))).toBe(
      '{"n":"<card-number>"}',
    );
  });

  it("a short one is hidden as a whole word only; one of two letters is not looked for", () => {
    expect(hidden({ cardNumber: "739" }, "code 739, order 17395")).toBe(
      "code <card-number>, order 17395",
    );
    expect(hidden({ cardNumber: "12" }, "12 items")).toBe("12 items");
  });

  it("the longer of two that begin alike is hidden whole; signs in a value are no pattern", () => {
    expect(
      hidden([{ cardNumber: "secret-a" }, { cardNumber: "secret-a.b+" }], "x secret-a.b+"),
    ).toBe("x <card-number>");
  });

  it("a date and a key stay as they are, and nothing held changes nothing", () => {
    const at = new Date(0);
    expect(hidden({ cardNumber: CARD }, { [CARD]: at })).toEqual({ [CARD]: at });
    const value = { note: CARD };
    expect(hidden({ note: CARD }, value)).toBe(value);
  });
});

describe("#1763: the errors and the entries of a record", () => {
  const hide = ownValuesHidden(
    { graph: { nodes: new Map(), dtos: new Map([["CardDto", CardDto]]) } },
    { cardNumber: CARD },
  );
  const error = { name: "E", code: "e", lineage: ["e"], message: `no ${CARD}` };

  it("an error: its text, details and causes; its class stays", () => {
    const shown = { ...error, message: "no <card-number>" };
    expect(shownErrorOf({ ...error, details: { said: CARD }, cause: error }, hide)).toEqual({
      ...shown,
      details: { said: "<card-number>" },
      cause: shown,
    });
  });

  it("an entry: its data and its error; what names it stays", () => {
    expect(shownEntriesOf([{ id: CARD, input: { note: CARD }, error }], hide)).toEqual([
      {
        id: CARD,
        input: { note: "<card-number>" },
        error: { ...error, message: "no <card-number>" },
      },
    ]);
  });

  it("what an error may quote is found behind its causes and among the errors it gathers", () => {
    const thrown = new Error(CARD);
    rememberQuoted(thrown, hide);
    rememberQuoted("a text", hide);
    const looped = new Error("outer", { cause: new AggregateError([thrown], "all") });
    thrown.cause = looped;

    expect(quotedValuesHidden(looped)(`x ${CARD}`)).toBe("x <card-number>");
    expect(quotedValuesHidden(new Error("other"))(CARD)).toBe(CARD);
  });

  it("an error that leaves two executions quotes the values of both", () => {
    const thrown = new Error("one two");
    rememberQuoted(thrown, (value) => String(value).replace("one", "1"));
    rememberQuoted(thrown, (value) => String(value).replace("two", "2"));
    expect(quotedValuesHidden(thrown)("one two")).toBe("1 2");
  });

  it("one error thrown by many executions, a constant of a module: nothing of them is kept", () => {
    const constant = new Error("the shop is closed");
    let asked = 0;
    for (let run = 0; run < 20_000; run += 1)
      rememberQuoted(constant, (value) => {
        asked += 1;
        return value;
      });
    asked = 0;
    expect(quotedErrorRecordOf(constant).message).toBe("the shop is closed");
    expect(asked).toBe(0);
  });

  it("one error given a new text by each of many executions: the last ones are remembered, without an overflow", () => {
    const shared = new Error("");
    for (let run = 0; run < 20_000; run += 1) {
      shared.message = `card ${String(run)}.`;
      rememberQuoted(shared, (value) =>
        typeof value === "string" ? value.replace(`card ${String(run)}.`, "<card>") : value,
      );
    }
    expect(quotedErrorRecordOf(shared).message).toBe("<card>");
  });

  it.each([
    ["a field of its own", { card: CARD }],
    ["an object of its own", { request: { headers: {} } }],
    ["a cause that is a text", { cause: `refused ${CARD}` }],
    ["a text among its errors", { errors: ["other", `refused ${CARD}`] }],
  ])("an error that holds a value in %s may be quoted by who reads it", (_, held) => {
    const thrown = Object.assign(new Error("refused"), held);
    rememberQuoted(thrown, hide);
    expect(quotedValuesHidden(thrown)(`no ${CARD}`)).toBe("no <card-number>");
  });

  it("an error whose class gives its details by a getter: they are looked at as well", () => {
    class Refused extends Error {
      get details(): object {
        return { note: `refused ${CARD}` };
      }
    }
    const thrown = new Refused("refused");
    rememberQuoted(thrown, hide);
    expect(JSON.stringify(quotedErrorRecordOf(thrown))).not.toContain(CARD);
  });

  it("a cause that is a text: hidden in the error's record", () => {
    const thrown = new Error("refused", { cause: `card ${CARD}` });
    rememberQuoted(thrown, hide);
    expect(quotedErrorRecordOf(thrown).cause?.message).toBe("card <card-number>");
  });
});

describe("#1763: data deeper than is walked", () => {
  const deep = (levels: number): string => "[".repeat(levels) + "]".repeat(levels);

  it("a JSON text and a value are hidden whole where they are too deep, without an overflow", () => {
    expect(hiddenByName(names, deep(100_000), displayMask)).toBe(HIDDEN_TEXT);
    const value = parsedJson(deep(5_000))?.value;
    expect(JSON.stringify(hiddenByName(names, value, displayMask))).toContain(HIDDEN_TEXT);
    expect(JSON.stringify(hidden({ cardNumber: CARD }, value))).toContain(HIDDEN_TEXT);
    expect(hiddenByName(names, deep(100), displayMask)).toBe(deep(100));
  });

  it("texts inside texts share one count of levels, also when read deep inside a call stack", () => {
    const nested = (texts: number, levels: number): unknown =>
      texts === 0 ? "x" : wrapped(JSON.stringify(nested(texts - 1, levels)), levels);
    const wrapped = (value: unknown, levels: number): unknown =>
      levels === 0 ? value : [wrapped(value, levels - 1)];
    const atDepth = <T>(frames: number, run: () => T): T =>
      frames === 0 ? run() : atDepth(frames - 1, run);

    const shown = atDepth(4_000, () => hiddenByName(names, nested(4, 60), displayMask));
    expect(JSON.stringify(shown)).toContain(HIDDEN_TEXT);
    expect(hiddenByName(names, nested(3, 60), displayMask)).toEqual(nested(3, 60));
    expect(atDepth(4_000, () => holdsNamed(names, nested(4, 60)))).toBe(true);
    expect(holdsNamed(names, nested(3, 60))).toBe(false);
  });

  it("brackets inside a text open nothing", () => {
    const text = JSON.stringify({ note: `x ${"[".repeat(500)}` });
    expect(hiddenByName(names, text, displayMask)).toBe(text);
  });
});
