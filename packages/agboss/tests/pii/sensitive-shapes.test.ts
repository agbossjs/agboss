/** Spec answer r2: a plain value is told by its fields, so what a DTO marks `sensitive` is hidden in it too. */
import { textHiderOf } from "../../src/pii/sensitive-text.js";
import { describe, expect, it } from "vitest";
import { PiiAction, PiiPolicy } from "../../src/index.js";
import { Float, Integer, Nested, Text } from "../../src/dto/index.js";
import { hydrated } from "../../src/dto/hydrate.js";
import { AIMessage, ToolMessage } from "../../src/langchain-adapter/messages.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { PiiKind } from "../../src/pii/kinds.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { NO_SHAPES, SensitiveShapes } from "../../src/pii/sensitive-shapes.js";
import { policySetOf } from "./policy-set.helpers.js";

@PiiPolicy({ name: "mail-pii-policy", rules: [PiiKind.Email.mask()] })
class MailPiiPolicy {}

class PayeeDto {
  @Integer({ prompt: "the account", sensitive: PiiAction.tokenize() })
  account!: number;
}

class PaymentDto {
  @Text({ prompt: "what for" })
  purpose!: string;

  @Float({ prompt: "how much", optional: true, sensitive: PiiAction.mask() })
  amount?: number;

  @Nested(PayeeDto, { prompt: "to whom", optional: true })
  payee?: PayeeDto;
}

class RefundDto {
  @Integer({ prompt: "the refund", sensitive: PiiAction.mask() })
  refund!: number;
}

const shapes = new SensitiveShapes({
  dtos: [PaymentDto],
  toolInputs: [
    ["pay-tool", PaymentDto],
    ["pay-tool", RefundDto],
  ],
});

describe("a plain object", () => {
  it("with the fields of a DTO shows its marked ones as their placeholders, at any depth", () => {
    const data = { list: [{ purpose: "rent", amount: 12.5, payee: { account: 7 } }] };

    expect(shapes.hiddenIn(data)).toEqual({
      list: [{ purpose: "rent", amount: "<amount>", payee: { account: "<account>" } }],
    });
    expect(data.list[0]?.amount).toBe(12.5);
  });

  it("that lacks a required field or has one the DTO does not declare is of no DTO: it is kept, not copied", () => {
    const data = [{ amount: 3 }, { purpose: "rent", amount: 3, kind: "agent" }];

    expect(shapes.hiddenIn(data)).toBe(data);
  });

  it("keeps a token and a placeholder as they are, and hides a text that only begins as one", () => {
    const of = (account: string) => shapes.hiddenIn({ account });

    expect(of("<account:ab12>")).toEqual({ account: "<account:ab12>" });
    expect(of("<account>")).toEqual({ account: "<account>" });
    expect(of("<account 7")).toEqual({ account: "<account>" });
  });

  it("in a cycle ends the walk", () => {
    const data: Record<string, unknown> = { payee: { account: 7 } };
    data.self = data;

    expect(shapes.hiddenIn(data)).toMatchObject({ payee: { account: "<account>" } });
  });
});

describe("a call of a tool", () => {
  it.each([
    ["a model's call", { name: "pay-tool", args: { amount: 3, extra: 1 } }, "args"],
    ["a step's call", { tool: "pay-tool", args: { amount: 3, extra: 1 } }, "args"],
    ["an event", { tool: "pay-tool", input: { amount: 3, extra: 1 } }, "input"],
  ])("%s: arguments the model got wrong are masked by the tool's input", (_, call, key) => {
    expect(shapes.hiddenIn(call)).toEqual({ ...call, [key]: { amount: "<amount>", extra: 1 } });
  });

  it("two tools of one name in an application: by both inputs", () => {
    expect(shapes.argumentsOf("pay-tool", { amount: 3, refund: 4 })).toEqual({
      amount: "<amount>",
      refund: "<refund>",
    });
  });

  it("a tool not known here: by any DTO that declares all the fields given", () => {
    expect(shapes.argumentsOf("answer-payment", { amount: 3 })).toEqual({ amount: "<amount>" });
    expect(shapes.argumentsOf("other-tool", { amount: 3, unit: "kg" })).toEqual({
      amount: 3,
      unit: "kg",
    });
  });
});

describe("a text that holds JSON", () => {
  const json = JSON.stringify({ purpose: "rent", amount: 12.5 });

  it("is written again with the field hidden, and stays the same text when it hides nothing", () => {
    expect(shapes.hiddenIn(json)).toBe('{"purpose":"rent","amount":"<amount>"}');
    const spaced = '{ "purpose": "rent", "note": "no amount" }';
    expect(shapes.hiddenIn(spaced)).toBe(spaced);
  });

  it("cut in the middle, or after other words: the field is told by its name, escaped too", () => {
    expect(shapes.hiddenIn(`${json.slice(0, -1)},"payee":{"acc… [truncated]`)).toBe(
      '{"purpose":"rent","amount":"<amount>","payee":{"acc… [truncated]',
    );
    expect(shapes.hiddenIn(`start pay: ${JSON.stringify({ content: json })}`)).toBe(
      String.raw`start pay: {"content":"{\"purpose\":\"rent\",\"amount\":\"<amount>\"}"}`,
    );
    expect(shapes.hiddenIn('pay: {"account": "a\\"b", "x": 1}')).toBe(
      'pay: {"account": "<account>", "x": 1}',
    );
    expect(shapes.hiddenIn(String.raw`pay: "{\"account\": \"ab\", \"x\": 1}"`)).toBe(
      String.raw`pay: "{\"account\": \"<account>\", \"x\": 1}"`,
    );
  });

  it("a long run of backslashes takes no more than a pass over the text", () => {
    const text = `amount ${"\\".repeat(200_000)}`;

    expect(shapes.hiddenIn(text)).toBe(text);
  });
});

describe("the mask of a workflow", () => {
  const mask = observabilityMaskOf(
    policySetOf(MailPiiPolicy),
    undefined,
    undefined,
    undefined,
    undefined,
    shapes,
  );

  it("reads a model's message: the arguments of its calls and the JSON of a tool's answer", async () => {
    const calls = [{ id: "1", name: "pay-tool", args: { amount: 3, extra: "bo@acme.com" } }];
    const said = [
      new AIMessage({ content: "", tool_calls: calls }),
      new ToolMessage({ content: '{"account":7}', tool_call_id: "1" }),
    ];

    const [asked, answered] = (await mask.value(said)) as [AIMessage, ToolMessage];

    expect(asked.tool_calls?.[0]?.args).toEqual({ amount: "<amount>", extra: "<email>" });
    expect(answered.content).toBe('{"account":"<account>"}');
  });

  it("of what a run reads back keeps the field, plain and hydrated, and masks the rest", async () => {
    const answer = { purpose: "bo@acme.com", amount: 3 };

    expect(await mask.stored?.(answer)).toEqual({ purpose: "<email>", amount: 3 });
    expect(JSON.stringify(await mask.stored?.(hydrated(PaymentDto, answer)))).toBe(
      '{"purpose":"<email>","amount":3}',
    );
  });

  it("with no workflow known still masks a value that has its class", async () => {
    const plain = observabilityMaskOf(new PiiPolicySet([], "k"));
    const value = hydrated(PaymentDto, { purpose: "rent", amount: 3 });

    expect(await plain.value(value)).toEqual({ purpose: "rent", amount: "<amount>" });
    expect(await plain.value({ purpose: "rent", amount: 3 })).toEqual({
      purpose: "rent",
      amount: 3,
    });
    expect(NO_SHAPES.with(shapes).hiddenIn({ account: 7 })).toEqual({ account: "<account>" });
  });

  it("a `bigint` a class holds unchecked is masked like a number", async () => {
    const value = Object.assign(new PayeeDto(), { account: 7n });

    expect(await mask.value(value)).toEqual({ account: "<account>" });
  });
});

describe("the fields hidden in a text that is not JSON as a whole", () => {
  const hide = textHiderOf(new Map([["account", () => "<account>"]]));
  const timeOf = (text: string): number => {
    const start = performance.now();
    hide(text);
    return performance.now() - start;
  };

  it.each([
    "\\",
    '"',
    '"account"',
    '"account": ',
    '"account":"',
    '"account":"\\',
    '"account":[',
    '"account":[\\',
    '"account":["',
    '"account":1',
    " ",
  ])("are found in one pass over a text that repeats %j", (unit) => {
    const [short, long] = [40_000, 160_000].map((length) => {
      const text = `"account"${unit.repeat(Math.ceil(length / unit.length))}`;
      return Math.min(...Array.from({ length: 5 }, () => timeOf(text)));
    });
    // four times the text: about four times as long, sixteen when a search begins again at every character
    expect((long ?? 0) / Math.max(short ?? 0, 0.05)).toBeLessThan(10);
  });
});

describe("a value of a field in a text that is no JSON as a whole", () => {
  const hide = textHiderOf(new Map([["account", () => "<account>"]]));
  /** `value` written `depth` strings deep. */
  const nested = (value: unknown, depth: number): string =>
    depth === 0 ? JSON.stringify(value) : JSON.stringify(nested(value, depth - 1));

  const VALUES = [
    'about 5\nand "six"',
    "back\\slash \\",
    ["one", 'two "]" three', { deep: [4] }],
    { iban: "GB82 }", owner: { name: 'Zoe "Z" ]' } },
    [],
    true,
    false,
    12.5,
  ];

  it("is hidden whole at every depth, whatever it holds, and the text around it stays", () => {
    for (const depth of [0, 1, 2, 3, 4])
      for (const value of VALUES) {
        const line = (account: unknown): string =>
          `finish desk: ${nested({ before: 1, account, after: "kept" }, depth)} done`;
        expect(hide(line(value))).toBe(line("<account>"));
      }
  });

  it("cut off anywhere shows nothing of itself", () => {
    const secret = ["alpha", { b: 'bravo "charlie" }' }, "delta\necho"];
    for (const depth of [0, 1, 2]) {
      const whole = `r: ${nested({ account: secret, after: 1 }, depth)}`;
      for (let end = whole.indexOf("alpha"); end <= whole.length; end += 1)
        expect(hide(whole.slice(0, end))).not.toMatch(/alp|bra|char|del|ech/);
    }
  });

  it("ends where the text around it was cut off", () => {
    const cut = JSON.stringify({ r: '{"account": ["alpha', next: "kept" });
    expect(hide(`x ${cut}`)).toBe(String.raw`x {"r":"{\"account\": \"<account>\"","next":"kept"}`);
  });

  it("is nothing for a null", () => {
    expect(hide('x {"account": null}')).toBe('x {"account": null}');
  });
});

describe("an instance of a DTO that marks nothing", () => {
  class QuoteDto {
    @Integer({ prompt: "the price" })
    refund!: number;

    @Text({ prompt: "free", optional: true })
    note?: string;
  }

  it("keeps its fields, whatever another DTO marks; what is in them is still read", () => {
    const quote = hydrated(QuoteDto, { refund: 42 });
    expect(shapes.hiddenIn({ quote })).toEqual({ quote });
    expect(shapes.hiddenIn({ quote: { refund: 42 } })).toEqual({ quote: { refund: "<refund>" } });
    const holder = Object.assign(new QuoteDto(), { refund: 1, note: { refund: 2 } });
    expect(shapes.hiddenIn(holder)).toEqual({ refund: 1, note: { refund: "<refund>" } });
  });
});
