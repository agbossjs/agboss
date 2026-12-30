/**
 * #1609: a model's signed or encrypted thinking goes back to it as it wrote it — its provider refuses a changed one — while
 * every other text is masked and revealed, and a judge's reading or a trace still masks it. What 0.1.3 revealed in a signed
 * one has its tokens again: the provider gets the very text it signed, and never the value.
 */
import { describe, expect, it } from "vitest";
import {
  AIMessage,
  HumanMessage,
  ToolMessage,
  type ContentBlock,
} from "../../src/langchain-adapter/index.js";
import { PiiAction } from "../../src/pii/index.js";
import { maskedMessageOf } from "../../src/pii/message-mask.js";
import { maskForModel, revealFromModel } from "../../src/pii/model-boundary.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { retokenisedText } from "../../src/pii/retokenised-text.js";

const EMAIL = "alice@example.com";
/** The tokens the 0.1.3 code makes of these values under the key `k`. */
const EMAIL_013 = "<email:e96bd4>";
const PHONE_013 = "<phone:138b76>";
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

    const { messages } = await maskForModel(set, [move], { [EMAIL_013]: EMAIL });

    expect(messages[0]?.content).toEqual([
      { ...signed, thinking: `write to ${EMAIL_013}` },
      sealed,
      { type: "thinking", thinking: `write to ${token}` },
      { type: "text", text: `to ${token}` },
    ]);
  });

  it("keeps its 0.1.3 token when a later tool result spells the value differently and gets a token of its own", async () => {
    const later = "+972 (50) 123-4567";
    const phones = new PiiPolicySet([], "k", [
      { value: later, label: "phone", action: PiiAction.tokenize() },
    ]);
    const move = new AIMessage({ content: [{ ...signed, thinking: "call +972 50 123 4567" }] });
    const result = new ToolMessage({ content: `is ${later}`, tool_call_id: "c1" });
    const known = { [PHONE_013]: "+972 50 123 4567" };

    const first = await maskForModel(phones, [move, result], known);

    const [own] = Object.keys(first.tokens);
    expect(own).toBe("<phone:c6a2d5f2175bbbce>");
    expect(first.messages.map(({ content }) => content)).toEqual([
      [{ ...signed, thinking: `call ${PHONE_013}` }],
      `is ${String(own)}`,
    ]);
    // and in the next request, which holds both tokens
    const next = await maskForModel(phones, [move, result], { ...first.tokens, ...known });
    expect(next.messages[0]?.content).toEqual([{ ...signed, thinking: `call ${PHONE_013}` }]);
  });

  it.each([
    ["name", "May", "May I ship it?"],
    ["age", "10", "Step 10: ship it"],
  ])(
    "of a run started on 0.1.4 keeps the model's own word that is also a known %s",
    async (label, value, thinking) => {
      const own = new PiiPolicySet([], "k", [{ value, label, action: PiiAction.tokenize() }]);
      const move = new AIMessage({ content: [{ ...signed, thinking }] });
      const input = new HumanMessage(value);
      const { tokens } = await maskForModel(own, [input], {});
      expect(Object.values(tokens)).toEqual([value]);

      // known from the checkpoint, and found in this very request
      for (const known of [tokens, {}]) {
        const { messages } = await maskForModel(own, [input, move], known);
        expect(messages[1]?.content).toEqual([{ ...signed, thinking }]);
      }
    },
  );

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

describe("#1609: a text with the values 0.1.3 revealed put back to its tokens", () => {
  const MAIL = "<email:7f3a91>";
  const PHONE = "<phone:001122>";

  it.each<[string, string, Record<string, string>, string]>([
    ["no value known", "to a@b.co", {}, "to a@b.co"],
    [
      "every place of every value",
      "a@b.co, 42, a@b.co",
      { [MAIL]: "a@b.co", "<age:001122>": "42" },
      `${MAIL}, <age:001122>, ${MAIL}`,
    ],
    [
      "the longer of two values at one place",
      "Ann Lee, Ann",
      { "<name:aaaaaa>": "Ann", "<name:bbbbbb>": "Ann Lee" },
      "<name:bbbbbb>, <name:aaaaaa>",
    ],
    [
      "a token holds a value in its own text",
      `${MAIL} is an email`,
      { "<word:aaaaaa>": "email" },
      `${MAIL} is an <word:aaaaaa>`,
    ],
    [
      "a short value is a whole word only",
      "in 2042, 42nd, 42.",
      { "<age:001122>": "42" },
      "in 2042, 42nd, <age:001122>.",
    ],
    [
      "a value of 7 is short, one of 8 is found in a word",
      "x1234567 xabcdefgh",
      { "<id:aaaaaa>": "1234567", "<id:bbbbbb>": "abcdefgh" },
      "x1234567 x<id:bbbbbb>",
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
      { "<name:aaaaaa>": "Ann-Marie" },
      "ANN-MARIE <name:aaaaaa>",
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
      { "<address:aaaaaa>": "5 Main Street" },
      "at <address:aaaaaa>",
    ],
    ["a value of one character is not looked for", "a b", { "<id:aaaaaa>": "a" }, "a b"],
    [
      "signs of a pattern are plain text",
      "a.b*(c) axb*(c)",
      { "<id:aaaaaa>": "a.b*(c)" },
      "<id:aaaaaa> axb*(c)",
    ],
    [
      "a value of separators alone is found as it is held",
      "x ---------- y",
      { "<id:aaaaaa>": "----------" },
      "x <id:aaaaaa> y",
    ],
    [
      "a token 0.1.3 made longer, for two values met on the shorter one, is its own up to 14 digits",
      "Ann, Bob",
      { "<name:aaaaaaaaaaaaaa>": "Ann", "<name:bbbbbbbbbbbbbbbb>": "Bob" },
      "<name:aaaaaaaaaaaaaa>, Bob",
    ],
    [
      "an e-mail with a sign that means something in a pattern, in another case",
      "to A^B@EXAMPLE.COM",
      { "<email:aaaaaa>": "a^b@example.com" },
      "to <email:aaaaaa>",
    ],
    [
      "words that end in a number, broken over a line, and not when their letters are apart",
      "at main\nstreet 12, at m-ain street 12",
      { "<address:aaaaaa>": "main street 12" },
      "at <address:aaaaaa>, at m-ain street 12",
    ],
    [
      "a value of eight characters, the shortest found in another spelling",
      "Ann\nHall, Ann\nHal",
      { "<name:aaaaaa>": "Ann Hall", "<name:bbbbbb>": "Ann Hal" },
      "<name:aaaaaa>, Ann\nHal",
    ],
  ])("%s", (_, given, tokens, expected) => {
    expect(retokenisedText(given, tokens)).toBe(expected);
  });
});
