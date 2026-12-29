/**
 * #1609: a model's signed or encrypted thinking goes back to it as it came — its provider refuses a changed one — while
 * every other text is masked and revealed, and a judge's reading or a trace still masks it.
 */
import { describe, expect, it } from "vitest";
import { AIMessage, HumanMessage, type ContentBlock } from "../../src/langchain-adapter/index.js";
import { PiiAction } from "../../src/pii/index.js";
import { maskedMessageOf } from "../../src/pii/message-mask.js";
import { maskForModel, revealFromModel } from "../../src/pii/model-boundary.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";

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
  it("goes to the model as it came; the text and the unsigned thinking beside it are masked", async () => {
    const token = await tokenOf();
    const move = new AIMessage({ content: [signed, sealed, unsigned, text] });

    const { messages } = await maskForModel(set, [move], {});

    expect(messages[0]?.content).toEqual([
      signed,
      sealed,
      { type: "thinking", thinking: `write to ${token}` },
      { type: "text", text: `to ${token}` },
    ]);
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
