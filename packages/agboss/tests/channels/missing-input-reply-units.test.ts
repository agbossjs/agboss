/** What a reply to the ask for missing inputs is read as without a model, and what the person is told it waits for. */
import { describe, expect, it } from "vitest";
import {
  descriptionOf,
  expectedReplyOf,
  type MissingInputField,
} from "../../src/channels/missing-input-format.js";
import { missingInputsDtoOf } from "../../src/channels/missing-input-dto.js";
import { readPlainReply } from "../../src/channels/missing-input-reply.js";
import { ValidationError } from "../../src/core/error-families/effect-errors.js";
import {
  Bool,
  DecimalString,
  Email,
  Enum,
  Float,
  Integer,
  KeyText,
  List,
  Nested,
  Text,
} from "../../src/dto/decorators.js";
import { jsonSchemaOf } from "../../src/dto/schema.js";
import { historyOf, listOf, optional } from "../../src/flow/dto-wrappers.js";
import { missingInputsValueOf } from "../../src/flow/runtime/missing-input-answer.js";

class CountDto {
  @Integer({ prompt: "how many", min: 0 })
  count!: number;
}
class RateDto {
  @Float()
  rate!: number;
}
class FlagDto {
  @Bool({ prompt: "whether it ships" })
  ships!: boolean;
}
class ToneDto {
  @Enum(["warm", "dry"])
  tone!: "warm" | "dry";
}
class NoteDto {
  @Text({ prompt: "a note" })
  note!: string;
}
class MailDto {
  @Email()
  to!: string;
}
class TagsDto {
  @List(Text)
  tags!: string[];
}
class HolderDto {
  @Nested(CountDto)
  inner!: CountDto;
}
class RefDto {
  @Text({ prompt: "the invoice", pattern: /^INV-\d+$/u })
  ref!: string;
}
class SlugDto {
  @KeyText()
  slug!: string;
}
class PriceDto {
  @DecimalString()
  price!: string;
}
class PaymentDto {
  @Integer({ prompt: "the amount" })
  amount!: number;

  @Enum(["USD", "JPY"], { default: "USD" })
  currency!: "USD" | "JPY";

  @Nested(CountDto, { optional: true })
  cap?: CountDto;
}
class PairDto {
  @Text({ prompt: "the order" })
  orderId!: string;

  @Integer({ optional: true })
  amount?: number;
}

const field = (name: string, shape: MissingInputField["shape"]): MissingInputField => ({
  name,
  shape,
});
const read = (fields: readonly MissingInputField[], reply: string) =>
  readPlainReply(fields, reply, (decision) => missingInputsValueOf(fields, decision));

describe("one plain value", () => {
  it.each([
    [CountDto, " 12\n", { count: 12 }],
    [CountDto, "+7", { count: 7 }],
    [RateDto, "-0.5", { rate: -0.5 }],
    [FlagDto, "True", { ships: true }],
    [FlagDto, "false", { ships: false }],
    [ToneDto, "dry", { tone: "dry" }],
    [ToneDto, " warm ", { tone: "warm" }],
    [RefDto, "INV-7", { ref: "INV-7" }],
    [PriceDto, "19.99", { price: "19.99" }],
    [RateDto, "0.125", { rate: 0.125 }],
    [RateDto, "1234.500", { rate: 1234.5 }],
    [RateDto, "12.5", { rate: 12.5 }],
    [RateDto, "9007199254740991", { rate: 9007199254740991 }],
    [MailDto, "ada@example.com", { to: "ada@example.com" }],
    [historyOf(CountDto), "3", { count: 3 }],
    [optional(CountDto), "3", { count: 3 }],
  ])("%o: %j is its value", (shape, reply, value) => {
    expect(read([field("in", shape)], reply)).toMatchObject({
      kind: "read",
      decision: { in: value },
    });
  });

  it.each([
    [CountDto, "12 items"],
    [CountDto, "1.5"],
    [CountDto, "1e3"],
    [CountDto, "0x10"],
    [CountDto, "-1"],
    [CountDto, "9007199254740993"],
    [RateDto, "0,5"],
    [RateDto, "Infinity"],
    // one thousand to half the world
    [RateDto, "1.000"],
    [RateDto, "-12.500"],
    [RateDto, "+999.999"],
    [PriceDto, "1.000"],
    // more digits than the number keeps
    [RateDto, "4503599627370497.3"],
    [RateDto, "0.1234567890123456"],
    [RateDto, "9007199254740993"],
    [RefDto, "wait, which one?"],
    [FlagDto, "yes"],
    [FlagDto, "1"],
    [ToneDto, "Dry"],
    [MailDto, "ada"],
    [NoteDto, '{"other": "x"}'],
    [NoteDto, "{not json"],
  ])("%o: %j is not guessed at", (shape, reply) => {
    expect(read([field("in", shape)], reply).kind).toBe("unread");
  });

  it.each([
    "wait, do NOT pay yet - which order is this?",
    "yes",
    "null",
    "0",
    "12",
    '"quoted"',
    "note",
    "note:",
    "note:   ",
    "note: <text>",
    "Re: note: x",
    "other: x",
  ])("a free text refuses nothing, so %j is no value of it", (reply) => {
    expect(read([field("in", NoteDto)], reply).kind).toBe("unread");
    expect(read([field("in", SlugDto)], reply.replace("note", "slug")).kind).toBe("unread");
  });

  it.each([
    ["note: call me first", "call me first"],
    [" note:call me first\n", "call me first"],
    ["note: note: twice", "note: twice"],
    ["note: line one\nline two", "line one\nline two"],
    ['note: "quoted"', '"quoted"'],
    ["note: {braces}", "{braces}"],
  ])("a free text said to be the value is it: %j", (reply, note) => {
    expect(read([field("in", NoteDto)], reply)).toMatchObject({
      kind: "read",
      decision: { in: { note } },
    });
  });

  it("the line is for a free text only: a number is written as it is", () => {
    expect(read([field("in", CountDto)], "count: 12").kind).toBe("unread");
  });

  it("the JSON object is taken for it too", () => {
    expect(read([field("in", CountDto)], '{"in": {"count": 4}}')).toMatchObject({
      kind: "read",
      decision: { in: { count: 4 } },
    });
  });
});

describe("a JSON reply is taken whole or not at all", () => {
  const payment = [field("payment", PaymentDto)];

  it.each([
    ["a misspelt key", '{"payment":{"amount":5000,"curency":"JPY"}}'],
    ["a key inside a nested value", '{"payment":{"amount":1,"cap":{"count":1,"cuont":2}}}'],
    ["a key given twice", '{"payment":{"amount":10,"amount":1000}}'],
    ["a key given twice, once escaped", '{"payment":{"amount":10,"\\u0061mount":1000}}'],
    ["a field given twice", '{"payment":{"amount":10},"payment":{"amount":1000}}'],
    ["a prototype", '{"payment":{"amount":1},"__proto__":{"amount":2}}'],
    ["a prototype inside", '{"payment":{"amount":1,"__proto__":{"currency":"JPY"}}}'],
    ["a number that reads as a thousand", '{"payment":{"amount":1.000}}'],
    ["a number past what is kept", '{"payment":{"amount":9007199254740993}}'],
  ])("%s", (_what, reply) => {
    expect(read(payment, reply).kind).toBe("unread");
  });

  it("the same key in two objects, a colon in a text and an exponent are nothing odd", () => {
    const items = [field("items", listOf(PaymentDto)), field("b", NoteDto)];
    const reply =
      '{"items":[{"amount":1},{"amount":2e2,"currency":"JPY"}],"b":{"note":"amount\\": 1.000"}}';

    expect(read(items, reply)).toMatchObject({
      kind: "read",
      decision: {
        items: [
          { amount: 1, currency: "USD" },
          { amount: 200, currency: "JPY" },
        ],
        b: { note: 'amount": 1.000' },
      },
    });
  });
});

describe("anything more needs the JSON object", () => {
  it.each([
    [[field("a", CountDto), field("b", NoteDto)], "12"],
    [[field("a", PairDto)], "o-1"],
    [[field("a", TagsDto)], "red"],
    [[field("a", HolderDto)], "12"],
    [[field("a", listOf(CountDto))], "12"],
    [[field("a", CountDto), field("b", NoteDto)], "null"],
    [[field("a", CountDto), field("b", NoteDto)], '[{"count": 1}]'],
  ])("case %#: a plain value is none", (fields, reply) => {
    expect(read(fields, reply).kind).toBe("unread");
  });

  it("a fault of the validation that is no refusal of the value is not swallowed", () => {
    const broken = new Error("no such input in this tree");
    expect(() =>
      readPlainReply([field("a", NoteDto)], "note: x", () => {
        throw broken;
      }),
    ).toThrow(broken);
    const refused = new ValidationError.DtoInvalid({ dto: "x", issues: [] });
    expect(
      readPlainReply([field("a", NoteDto)], "note: x", () => {
        throw refused;
      }),
    ).toEqual({ kind: "unread", cause: refused });
  });
});

describe("what the person is told", () => {
  it.each([
    [[field("a", CountDto)], "a plain value: <whole number>"],
    [[field("a", RateDto)], "a plain value: <number>"],
    [[field("a", FlagDto)], "a plain value: true or false"],
    [[field("a", ToneDto)], "a plain value: warm or dry"],
    [[field("a", NoteDto)], "a line: note: <text>"],
    [[field("a", SlugDto)], "a line: slug: <key-text>"],
    [[field("a", RefDto)], "a plain value: <text>"],
    [[field("a", MailDto)], "a plain value: <email>"],
    [
      [field("a", PairDto)],
      'a JSON object: {"a": {"orderId": <text>, "amount" (optional): <whole number>}}',
    ],
    [[field("a", TagsDto)], 'a JSON object: {"a": {"tags": [<text>]}}'],
    [[field("a", HolderDto)], 'a JSON object: {"a": {"inner": {"count": <whole number>}}}'],
    [
      [field("a", listOf(CountDto, NoteDto)), field("b", NoteDto)],
      'a JSON object: {"a": [{"count": <whole number>} or {"note": <text>}], "b": {"note": <text>}}',
    ],
  ])("case %#", (fields, text) => {
    expect(expectedReplyOf(fields)).toBe(text);
  });

  it("a field's meaning is its DTO's prompts; a field with none is its name", () => {
    expect(descriptionOf(PairDto)).toBe("orderId: the order; amount");
    expect(descriptionOf(listOf(CountDto, NoteDto))).toBe("count: how many | note: a note");
  });
});

describe("the answer a model interpreter is asked for", () => {
  it("has a field per missing input, each its live DTO, all required", () => {
    const dto = missingInputsDtoOf([field("a", CountDto), field("b", listOf(NoteDto))]);

    expect(dto === undefined ? undefined : jsonSchemaOf(dto)).toMatchObject({
      properties: {
        a: { description: "count: how many", properties: { count: { type: "integer" } } },
        b: { type: "array", items: { properties: { note: { type: "string" } } } },
      },
      required: ["a", "b"],
    });
  });

  it("is none for a list of several classes", () => {
    expect(missingInputsDtoOf([field("a", listOf(CountDto, NoteDto))])).toBeUndefined();
  });
});
