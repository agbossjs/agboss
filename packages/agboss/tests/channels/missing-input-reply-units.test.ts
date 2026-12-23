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
import { Bool, Float, Email, Enum, Integer, List, Nested, Text } from "../../src/dto/decorators.js";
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
    [NoteDto, "12", { note: "12" }],
    [NoteDto, '"quoted"', { note: '"quoted"' }],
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
    [FlagDto, "yes"],
    [FlagDto, "1"],
    [ToneDto, "Dry"],
    [MailDto, "ada"],
    [NoteDto, '{"other": "x"}'],
    [NoteDto, "{not json"],
  ])("%o: %j is not guessed at", (shape, reply) => {
    expect(read([field("in", shape)], reply).kind).toBe("unread");
  });

  it("the JSON object is taken for it too", () => {
    expect(read([field("in", CountDto)], '{"in": {"count": 4}}')).toMatchObject({
      kind: "read",
      decision: { in: { count: 4 } },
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
      readPlainReply([field("a", NoteDto)], "x", () => {
        throw broken;
      }),
    ).toThrow(broken);
    const refused = new ValidationError.DtoInvalid({ dto: "x", issues: [] });
    expect(
      readPlainReply([field("a", NoteDto)], "x", () => {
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
    [[field("a", ToneDto)], 'a plain value: "warm" or "dry"'],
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
