/**
 * What a reply with no `field:` is taken as the value of an ask for one plain field (#1571): only a text that is the value and
 * nothing else. A kind whose value could be somebody's word ("no", "wait") is answered `field: value`.
 */
import { describe, expect, it } from "vitest";
import {
  expectedReplyOf,
  type MissingInputField,
} from "../../src/channels/missing-input-format.js";
import { readPlainReply } from "../../src/channels/missing-input-reply.js";
import {
  Bool,
  CountryCode,
  CurrencyCode,
  DecimalString,
  Email,
  Enum,
  Float,
  Integer,
  IsoDate,
  IsoDateTime,
  IsoDuration,
  KeyText,
  List,
  MediaType,
  Nested,
  PhoneNumber,
  Text,
  TimeZone,
  Url,
  Uuid,
} from "../../src/dto/decorators.js";
import { listOf } from "../../src/flow/dto-wrappers.js";
import { missingInputsValueOf } from "../../src/flow/runtime/missing-input-answer.js";

class OrderDto {
  @Text({ pattern: /ORD-\d+/u })
  v!: string;
}
class LineDto {
  @Text({ pattern: /^ORD-\d+$/gmu })
  v!: string;
}
class EitherDto {
  @Text({ pattern: /ORD|ORD-\d+/u })
  v!: string;
}
class AnyDto {
  @Text({ pattern: /.+/su })
  v!: string;
}
class OrderKeyDto {
  @KeyText({ pattern: /ORD-\d+/u })
  v!: string;
}
class TextDto {
  @Text()
  v!: string;
}
class KeyDto {
  @KeyText()
  v!: string;
}
class UrlDto {
  @Url()
  v!: string;
}
class CountryDto {
  @CountryCode()
  v!: string;
}
class CurrencyDto {
  @CurrencyCode()
  v!: string;
}
class MediaDto {
  @MediaType()
  v!: string;
}
class IntDto {
  @Integer()
  v!: number;
}
class FloatDto {
  @Float()
  v!: number;
}
class MoneyDto {
  @DecimalString({ scale: 2 })
  v!: string;
}
class MoneyKeptDto {
  @DecimalString({ scale: 3 })
  v!: string;
}
class BoolDto {
  @Bool()
  v!: boolean;
}
class EnumDto {
  @Enum(["pay", "do not pay"])
  v!: "pay" | "do not pay";
}
class EmailDto {
  @Email()
  v!: string;
}
class UuidDto {
  @Uuid()
  v!: string;
}
class DateDto {
  @IsoDate()
  v!: string;
}
class DateTimeDto {
  @IsoDateTime()
  v!: string;
}
class DurationDto {
  @IsoDuration()
  v!: string;
}
class PhoneDto {
  @PhoneNumber()
  v!: string;
}
class ZoneDto {
  @TimeZone()
  v!: string;
}

type Shape = MissingInputField["shape"];
const fieldsOf = (shape: Shape): readonly MissingInputField[] => [{ name: "in", shape }];
/** The value the reply gives; `undefined` when the person is asked again. */
function valueOf(shape: Shape, reply: string): unknown {
  const fields = fieldsOf(shape);
  const got = readPlainReply(fields, reply, (value) => missingInputsValueOf(fields, value));
  return got.kind === "read" ? (got.decision as { in: { v: unknown } }).in.v : undefined;
}

const UUID = "7b0f3f0e-8a63-4b8e-9d25-0f3f0e8a634b";

/** Every kind a bare reply may answer: a value of it, and what the person is told to write. */
const BARE: readonly (readonly [string, Shape, string, unknown, string])[] = [
  ["a whole number", IntDto, "12", 12, "a plain value: <whole number>"],
  ["a number", FloatDto, "1.5", 1.5, "a plain value: <number>"],
  ["money", MoneyDto, "19.99", "19.99", "a plain value: <decimal-string>"],
  ["a flag", BoolDto, "true", true, "a plain value: true or false"],
  ["a choice", EnumDto, "do not pay", "do not pay", "a plain value: pay or do not pay"],
  ["an e-mail address", EmailDto, "a@b.co", "a@b.co", "a plain value: <email>"],
  ["a uuid", UuidDto, UUID, UUID, "a plain value: <uuid>"],
  ["a date", DateDto, "2026-03-04", "2026-03-04", "a plain value: <date>"],
  [
    "a date-time",
    DateTimeDto,
    "2026-03-04T10:00:00Z",
    "2026-03-04T10:00:00Z",
    "a plain value: <date-time>",
  ],
  ["a duration", DurationDto, "P1D", "P1D", "a plain value: <duration>"],
  ["a phone number", PhoneDto, "+972521234567", "+972521234567", "a plain value: <phone-number>"],
  ["a time zone", ZoneDto, "Asia/Jerusalem", "Asia/Jerusalem", "a plain value: <time-zone>"],
  ["a text of a pattern", OrderDto, "ORD-17", "ORD-17", "a line: v: <text>"],
  ["a key of a pattern", OrderKeyDto, "ORD-17", "ORD-17", "a line: v: <key-text>"],
  ["a longer alternative of a pattern", EitherDto, "ORD-17", "ORD-17", "a line: v: <text>"],
  ["a web address", UrlDto, "https://a.co/x", "https://a.co/x", "a line: v: <url>"],
  ["an http web address", UrlDto, "http://a.co/x", "http://a.co/x", "a line: v: <url>"],
];

/** A sentence, a question or a refusal around the value. */
const AROUND: readonly ((value: string) => string)[] = [
  (v) => `do NOT pay ${v}, it is a duplicate`,
  (v) => `${v}?`,
  (v) => `is it ${v}?`,
  (v) => `no, ${v} is wrong`,
  (v) => `not ${v}`,
  (v) => `${v} or 7`,
  (v) => `${v}\nwait, do not pay`,
  (v) => `wait\n${v}`,
  (v) => `> ${v}\nno`,
  (v) => `${v}\n${v}`,
  (v) => `wait: ${v}`,
  (v) => `не ${v}`,
  (v) => `לא ${v}`,
  (v) => `"${v}"`,
  (v) => `~~${v}~~`,
];

describe("a kind that a bare reply answers", () => {
  it.each(BARE)("%s: the value alone, trimmed", (_what, shape, reply, value, expected) => {
    expect(valueOf(shape, reply)).toBe(value);
    expect(valueOf(shape, ` ${reply}\n`)).toBe(value);
    expect(expectedReplyOf(fieldsOf(shape))).toBe(expected);
  });

  it.each(BARE)("%s: anything said around the value asks again", (_what, shape, reply) => {
    for (const around of AROUND)
      expect(valueOf(shape, around(reply)), around(reply)).toBeUndefined();
  });
});

class PrefixedOrderDto {
  @Text({ pattern: /(?:v:)?ORD-\d+/u })
  v!: string;
}
class CaseInsensitiveOrderDto {
  @Text({ pattern: /ord-\d+/giu })
  v!: string;
}

describe("a reply that says two things", () => {
  it("strips the field label when a pattern also accepts it without a space", () => {
    expect(valueOf(PrefixedOrderDto, "v:ORD-17")).toBe("ORD-17");
    expect(valueOf(CaseInsensitiveOrderDto, "ORD-17")).toBe("ORD-17");
    expect(valueOf(LineDto, "ORD-17")).toBe("ORD-17");
  });
  it.each([
    "v: ACC-1\nv: ACC-2",
    "v: ACC-1\n  v:ACC-2",
    "v: ACC-1\r\nv: ACC-1",
    "v: <text>\nwhat do I write here?",
    "v: <text> ACC-1",
  ])("%j: the field twice, or the card's own line, asks again", (reply) => {
    expect(valueOf(TextDto, reply)).toBeUndefined();
  });

  it("a text of several lines, or one that names the field in a line, is one value", () => {
    expect(valueOf(TextDto, "v: line one\nline two")).toBe("line one\nline two");
    expect(valueOf(TextDto, "v: see v: below\nand av: too")).toBe("see v: below\nand av: too");
  });
});

class PriceDto {
  @DecimalString()
  price!: string;

  @Text()
  note!: string;
}
class OfferDto {
  @Nested(PriceDto)
  main!: PriceDto;

  @List(PriceDto)
  more!: PriceDto[];

  @List(DecimalString)
  steps!: string[];
}

describe("money in a JSON reply is read as in a plain one", () => {
  const price = (value: string) => ({ price: value, note: "1.000" });
  const offer = (main: string, more: string, step: string) => ({
    in: { main: price(main), more: [price("1.5"), price(more)], steps: ["2", step] },
  });
  const kindOf = (shape: Shape, value: unknown): string => {
    const fields = fieldsOf(shape);
    return readPlainReply(fields, JSON.stringify(value), (given) =>
      missingInputsValueOf(fields, given),
    ).kind;
  };

  it("one that says a thousand or one, at any depth, asks again; a text that looks so does not", () => {
    expect(valueOf(MoneyKeptDto, '{"in":{"v":"1.000"}}')).toBeUndefined();
    expect(valueOf(MoneyKeptDto, '{"in":{"v":"1.00"}}')).toBe("1.00");
    expect(kindOf(OfferDto, offer("1.5", "2.5", "3.5"))).toBe("read");
    expect(kindOf(OfferDto, offer("1.000", "2.5", "3.5"))).toBe("unread");
    expect(kindOf(OfferDto, offer("1.5", "-12.500", "3.5"))).toBe("unread");
    expect(kindOf(OfferDto, offer("1.5", "2.5", "999.999"))).toBe("unread");
    expect(kindOf(listOf(PriceDto), { in: [price("1.5"), price("1.000")] })).toBe("unread");
    expect(kindOf(listOf(PriceDto, MoneyKeptDto), { in: [{ v: "1.000" }] })).toBe("unread");
    const nonString = readPlainReply(fieldsOf(MoneyKeptDto), '{"in":{"v":[["1.123"]]}}', (given) =>
      missingInputsValueOf(fieldsOf(MoneyKeptDto), given),
    );
    expect(nonString.kind).toBe("unread");
    expect(nonString.kind === "unread" ? nonString.cause : undefined).not.toBeInstanceOf(
      SyntaxError,
    );
    const listOfTexts = fieldsOf(
      class {
        @List(Text)
        items!: string[];
      },
    );
    expect(
      readPlainReply(listOfTexts, '{"in":{"items":["1.000"]}}', (given) =>
        missingInputsValueOf(listOfTexts, given),
      ).kind,
    ).toBe("read");
    const twoFields: readonly MissingInputField[] = [
      { name: "a", shape: MoneyKeptDto },
      { name: "b", shape: MoneyKeptDto },
    ];
    const oneGrouped = readPlainReply(twoFields, '{"a":{"v":"1.000"},"b":{"v":"1.5"}}', (given) =>
      missingInputsValueOf(twoFields, given),
    );
    expect(oneGrouped.kind).toBe("unread");
    expect(oneGrouped.kind === "unread" ? (oneGrouped.cause as Error).message : "").toBe(
      "a number of the reply can be read in two ways",
    );
  });

  it("a value of another shape is the validation's to refuse", () => {
    for (const value of [
      null,
      1,
      "x",
      [],
      [null],
      { in: null },
      { in: [1] },
      { in: { more: 5 } },
    ]) {
      const got = readPlainReply(fieldsOf(OfferDto), JSON.stringify(value), (given) =>
        missingInputsValueOf(fieldsOf(OfferDto), given),
      );
      expect(got.kind).toBe("unread");
      expect(got.kind === "unread" ? got.cause : undefined).not.toBeInstanceOf(TypeError);
    }
  });
});

describe("a value that may be somebody's word", () => {
  it.each<[string, Shape, readonly string[]]>([
    ["a text", TextDto, ["no", "ACC-1"]],
    ["a key", KeyDto, ["no", "acc-1"]],
    ["a text whose pattern takes a sentence", AnyDto, ["do NOT pay 17", "wait", "стоп"]],
    ["a text whose pattern is anchored to a line", LineDto, ["ORD-17\nwait, do not pay"]],
    [
      "an address",
      UrlDto,
      ["wait: which one?", "no: do not pay", "Stop:", "stop:17", "mailto:a@b.co"],
    ],
    ["a country", CountryDto, ["NO", "IL"]],
    ["a currency", CurrencyDto, ["ALL", "USD"]],
    ["a media type", MediaDto, ["n/a", "yes/no", "application/pdf"]],
  ])("%s asks again", (_what, shape, replies) => {
    for (const reply of replies) expect(valueOf(shape, reply), reply).toBeUndefined();
    expect(expectedReplyOf(fieldsOf(shape))).toMatch(/^a line: v: </u);
  });

  it.each<[Shape, string]>([
    [TextDto, "ACC-1"],
    [KeyDto, "acc-1"],
    [AnyDto, "wait"],
    [OrderDto, "ORD-17"],
    [UrlDto, "mailto:a@b.co"],
    [CountryDto, "NO"],
    [CurrencyDto, "USD"],
    [MediaDto, "application/pdf"],
  ])("case %#: `field: value` is it", (shape, value) => {
    expect(valueOf(shape, `v: ${value}`)).toBe(value);
    expect(valueOf(shape, "v:")).toBeUndefined();
  });

  it("the kind still refuses what it does not take, and what the card shows", () => {
    expect(valueOf(CountryDto, "v: Norway")).toBeUndefined();
    expect(valueOf(OrderDto, "v: wait")).toBeUndefined();
    expect(valueOf(UrlDto, "v: <url>")).toBeUndefined();
  });
});
