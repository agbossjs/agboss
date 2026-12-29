/**
 * #1609: a model's signed or encrypted thinking goes back to it as it wrote it — its provider refuses a changed one — while
 * every other text is masked and revealed, and a judge's reading or a trace still masks it. What 0.1.3 revealed in a signed
 * one has its tokens again: the provider gets the very text it signed, and never the value.
 */
import { describe, expect, it } from "vitest";
import { AIMessage, HumanMessage, type ContentBlock } from "../../src/langchain-adapter/index.js";
import { PiiAction } from "../../src/pii/index.js";
import { maskedMessageOf } from "../../src/pii/message-mask.js";
import { maskForModel, revealFromModel } from "../../src/pii/model-boundary.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { retokenisedText } from "../../src/pii/retokenised-text.js";

const EMAIL = "alice@example.com";
const set = new PiiPolicySet([], "k", [
  { value: EMAIL, label: "email", action: PiiAction.tokenize() },
]);
const signed = { type: "thinking", thinking: `write to ${EMAIL}`, signature: "SIG", writer: "x" };
const sealed = { type: "redacted_thinking", data: `ENC ${EMAIL}` };
const unsigned = { type: "thinking", thinking: `write to ${EMAIL}` };
const text = { type: "text", text: `to ${EMAIL}` };

const tokenOf = async (): Promise<string> => {
  const { tokens } = await maskForModel(set, [new HumanMessage(EMAIL)], {});
  return String(Object.keys(tokens)[0]);
};

describe("#1609: sealed thinking at the model boundary", () => {
  it("with a value 0.1.3 revealed in it goes to the model with the token it was signed with, all else of it as it came", async () => {
    const token = await tokenOf();
    const move = new AIMessage({ content: [signed, sealed, unsigned, text] });

    const { messages } = await maskForModel(set, [move], { [token]: EMAIL });

    expect(messages[0]?.content).toEqual([
      { ...signed, thinking: `write to ${token}` },
      sealed,
      { type: "thinking", thinking: `write to ${token}` },
      { type: "text", text: `to ${token}` },
    ]);
  });

  it("has the token of a value the same request finds only after it", async () => {
    const token = await tokenOf();
    const move = new AIMessage({ content: [signed, text] });

    const { messages, tokens } = await maskForModel(set, [move], {});

    expect(messages[0]?.content).toEqual([
      { ...signed, thinking: `write to ${token}` },
      { type: "text", text: `to ${token}` },
    ]);
    expect(tokens).toEqual({ [token]: EMAIL });
  });

  it("is not searched for values the execution does not hold: the model wrote them, and signed them", async () => {
    const { messages, tokens } = await maskForModel(
      set,
      [new AIMessage({ content: [signed] })],
      {},
    );

    expect(messages[0]?.content).toEqual([signed]);
    expect(tokens).toEqual({});
  });

  it("in a message that is no model's it is a text like any other", async () => {
    const token = await tokenOf();

    const { messages } = await maskForModel(set, [new HumanMessage({ content: [signed] })], {});

    expect(messages[0]?.content).toEqual([{ ...signed, thinking: `write to ${token}` }]);
  });

  it("comes from the model as it is, its tokens left in it and none of them unknown", async () => {
    const token = await tokenOf();
    const known = { ...signed, thinking: `write to ${token} and [EMAIL_deadbeef]` };
    const content: ContentBlock[] = [known, sealed, { type: "text", text: `to ${token}` }];

    const { move, unknownTokens } = revealFromModel(new AIMessage({ content }), {
      [token]: EMAIL,
    });

    expect(move.content).toEqual([known, sealed, text]);
    expect(unknownTokens).toEqual([]);
    // and back again: the very bytes the model wrote
    const { messages } = await maskForModel(set, [move], { [token]: EMAIL });
    expect(messages[0]?.content).toEqual(content);
  });

  it("anyone else's reading of the message masks it", async () => {
    const shown = await maskedMessageOf(
      new AIMessage({ content: [signed, sealed] }),
      (value: string) => Promise.resolve(value.replaceAll(EMAIL, "***")),
    );

    expect(shown.content).toEqual([
      { ...signed, thinking: "write to ***" },
      { ...sealed, data: "ENC ***" },
    ]);
  });
});

describe("#1609: a text with its known values put back to their tokens", () => {
  const MAIL = "<email:7f3a91c2d4e5b608>";
  const PHONE = "<phone:00112233445566aa>";

  it.each<[string, string, Record<string, string>, string]>([
    ["no value known", "to a@b.co", {}, "to a@b.co"],
    [
      "every place of every value",
      "a@b.co, 42, a@b.co",
      { [MAIL]: "a@b.co", "<age:0011223344556677>": "42" },
      `${MAIL}, <age:0011223344556677>, ${MAIL}`,
    ],
    [
      "the longer of two values at one place",
      "Ann Lee, Ann",
      { "<name:aaaaaaaaaaaaaaaa>": "Ann", "<name:bbbbbbbbbbbbbbbb>": "Ann Lee" },
      "<name:bbbbbbbbbbbbbbbb>, <name:aaaaaaaaaaaaaaaa>",
    ],
    [
      "a token holds a value in its own text",
      `${MAIL} is an email`,
      { "<word:aaaaaaaaaaaaaaaa>": "email" },
      `${MAIL} is an <word:aaaaaaaaaaaaaaaa>`,
    ],
    [
      "a short value is a whole word only",
      "in 2042, 42nd, 42.",
      { "<age:0011223344556677>": "42" },
      "in 2042, 42nd, <age:0011223344556677>.",
    ],
    [
      "a value of 7 is short, one of 8 is found in a word",
      "x1234567 xabcdefgh",
      { "<id:aaaaaaaaaaaaaaaa>": "1234567", "<id:bbbbbbbbbbbbbbbb>": "abcdefgh" },
      "x1234567 x<id:bbbbbbbbbbbbbbbb>",
    ],
    [
      "an e-mail in other letters is the same value",
      "to A@B.co",
      { [MAIL]: "a@b.CO" },
      `to ${MAIL}`,
    ],
    [
      "another value in other letters is another",
      "ANN-MARIE Ann-Marie",
      { "<name:aaaaaaaaaaaaaaaa>": "Ann-Marie" },
      "ANN-MARIE <name:aaaaaaaaaaaaaaaa>",
    ],
    [
      "a long number with other separators is the same value",
      "call +972 (50) 123-45.67 or +972-50-1234567",
      { [PHONE]: "+972501234567" },
      `call ${PHONE} or ${PHONE}`,
    ],
    [
      "a short number is found as it is held",
      "1-234 and 1 234",
      { [PHONE]: "1-234" },
      `${PHONE} and 1 234`,
    ],
    [
      "other spaces are the same value",
      "at 5  Main\nStreet",
      { "<address:aaaaaaaaaaaaaaaa>": "5 Main Street" },
      "at <address:aaaaaaaaaaaaaaaa>",
    ],
    ["a value of one character is not looked for", "a b", { "<id:aaaaaaaaaaaaaaaa>": "a" }, "a b"],
    [
      "signs of a pattern are plain text",
      "a.b*(c) axb*(c)",
      { "<id:aaaaaaaaaaaaaaaa>": "a.b*(c)" },
      "<id:aaaaaaaaaaaaaaaa> axb*(c)",
    ],
    [
      "a value of separators alone is found as it is held",
      "x ---------- y",
      { "<id:aaaaaaaaaaaaaaaa>": "----------" },
      "x <id:aaaaaaaaaaaaaaaa> y",
    ],
  ])("%s", (_, given, tokens, expected) => {
    expect(retokenisedText(given, tokens)).toBe(expected);
  });
});
