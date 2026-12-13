/** #1518: the conversation as Gemini's `contents`: its turns, its system instruction, its tool results. */
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { blockOfPart } from "../../../src/models/content.js";
import { conversationOf } from "../../../src/models/gemini/gemini-contents.js";
import { signedCall } from "../../../src/models/gemini/gemini-signature.js";

const call = (name: string, id?: string) => ({
  name,
  args: { n: 1 },
  type: "tool_call" as const,
  ...(id === undefined ? {} : { id }),
});
const messageOf = (error: unknown) => (error as Error).message;
const failureOf = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    return messageOf(error);
  }
  return "no failure";
};

describe("#1518: the turns of a conversation", () => {
  it("a human turn, a model turn with its text and then its calls, and the results as one user turn", () => {
    const first = call("f", "c1");
    const second = call("g", "c2");

    const { contents, systemInstruction } = conversationOf(
      [
        new HumanMessage("go"),
        new AIMessage({ content: "ok", tool_calls: [first, second] }),
        new ToolMessage({ tool_call_id: "c1", content: "one" }),
        new ToolMessage({ tool_call_id: "c2", content: "two", status: "error" }),
      ],
      "gemini-2.5-flash",
    );

    expect(systemInstruction).toBeUndefined();
    expect(contents).toStrictEqual([
      { role: "user", parts: [{ text: "go" }] },
      {
        role: "model",
        parts: [
          { text: "ok" },
          { functionCall: { name: "f", args: { n: 1 } } },
          { functionCall: { name: "g", args: { n: 1 } } },
        ],
      },
      {
        role: "user",
        parts: [
          { functionResponse: { name: "f", response: { output: "one" } } },
          { functionResponse: { name: "g", response: { error: "two" } } },
        ],
      },
    ]);
  });

  it("consecutive user messages are one turn, in order; a model turn between keeps them two", () => {
    const { contents } = conversationOf(
      [
        new HumanMessage("a"),
        new HumanMessage("b"),
        new HumanMessage("c"),
        new AIMessage("x"),
        new HumanMessage("d"),
      ],
      "m",
    );

    expect(contents).toStrictEqual([
      { role: "user", parts: [{ text: "a" }, { text: "b" }, { text: "c" }] },
      { role: "model", parts: [{ text: "x" }] },
      { role: "user", parts: [{ text: "d" }] },
    ]);
  });

  it("two model messages in a row stay two turns", () => {
    const { contents } = conversationOf([new AIMessage("x"), new AIMessage("y")], "m");

    expect(contents.map((turn) => turn.role)).toEqual(["model", "model"]);
  });

  it("a message whose tool calls are not there at all has none", () => {
    const bare = new AIMessage({ content: "x" });
    Object.assign(bare, { tool_calls: undefined });
    const result = new ToolMessage({ tool_call_id: "c", name: "f", content: "r" });

    const { contents } = conversationOf([bare, result], "m");

    expect(contents).toStrictEqual([
      { role: "model", parts: [{ text: "x" }] },
      { role: "user", parts: [{ functionResponse: { name: "f", response: { output: "r" } } }] },
    ]);
  });

  it("a message with no parts is no turn", () => {
    const { contents } = conversationOf(
      [
        new HumanMessage(""),
        new AIMessage(""),
        new HumanMessage({ content: [{ type: "text", text: "" }] }),
      ],
      "m",
    );

    expect(contents).toStrictEqual([]);
  });

  it("the system messages are the instruction, their texts in order, and no file", () => {
    const file = blockOfPart({ kind: "image", mediaType: "image/png", data: "AAAA" });

    const { systemInstruction, contents } = conversationOf(
      [
        new SystemMessage("one"),
        new SystemMessage({ content: [{ type: "text", text: "two" }, file] }),
        new HumanMessage("hi"),
      ],
      "m",
    );

    expect(systemInstruction).toStrictEqual({ parts: [{ text: "one" }, { text: "two" }] });
    expect(contents).toStrictEqual([{ role: "user", parts: [{ text: "hi" }] }]);
  });

  it("a conversation with no system message has no systemInstruction at all", () => {
    expect(conversationOf([new HumanMessage("hi")], "m")).not.toHaveProperty("systemInstruction");
  });

  it("a file is an inlineData part in its place", () => {
    const { contents } = conversationOf(
      [
        new HumanMessage({
          content: [
            { type: "text", text: "see" },
            blockOfPart({ kind: "file", mediaType: "application/pdf", data: "BBBB" }),
          ],
        }),
      ],
      "m",
    );

    expect(contents[0]?.parts).toStrictEqual([
      { text: "see" },
      { inlineData: { mimeType: "application/pdf", data: "BBBB" } },
    ]);
  });
});

describe("#1518: the calls of a model turn", () => {
  it("a call carries the signature its model made, and one made by another model carries none", () => {
    const signed = signedCall(call("f", "c1"), "SIG", "gemini-3-pro");
    const other = signedCall(call("g", "c2"), "OLD", "gemini-2.5-pro");
    const plain = call("h", "c3");
    const messages = [new AIMessage({ content: "", tool_calls: [signed, other, plain] })];

    const parts = conversationOf(messages, "gemini-3-pro").contents[0]?.parts;

    expect(parts).toStrictEqual([
      { functionCall: { name: "f", args: { n: 1 } }, thoughtSignature: "SIG" },
      { functionCall: { name: "g", args: { n: 1 } } },
      { functionCall: { name: "h", args: { n: 1 } } },
    ]);
  });

  it("a model message with calls and no text is the calls", () => {
    const { contents } = conversationOf(
      [new AIMessage({ content: "", tool_calls: [call("f", "c")] })],
      "m",
    );

    expect(contents[0]?.parts).toHaveLength(1);
  });

  it("a result is named by the message, else by the call it answers, a call with no id answered by an empty one", () => {
    const { contents } = conversationOf(
      [
        new AIMessage({ content: "", tool_calls: [call("f", "c1"), call("noid")] }),
        new ToolMessage({ tool_call_id: "c1", content: "a" }),
        new ToolMessage({ tool_call_id: "", content: "b" }),
        new ToolMessage({ tool_call_id: "zzz", name: "named", content: "c" }),
      ],
      "m",
    );

    expect(contents[1]?.parts).toStrictEqual([
      { functionResponse: { name: "f", response: { output: "a" } } },
      { functionResponse: { name: "noid", response: { output: "b" } } },
      { functionResponse: { name: "named", response: { output: "c" } } },
    ]);
  });

  it("a result of a call the conversation does not hold is refused", () => {
    expect(
      failureOf(() =>
        conversationOf([new ToolMessage({ tool_call_id: "ghost", content: "x" })], "m"),
      ),
    ).toBe("a tool result answers a call the conversation does not hold");
  });

  it("the text of a result is its text parts, joined; its files and its empty parts are no text", () => {
    const { contents } = conversationOf(
      [
        new AIMessage({ content: "", tool_calls: [call("f", "c1")] }),
        new ToolMessage({
          tool_call_id: "c1",
          content: [
            { type: "text", text: "a" },
            { type: "text", text: "" },
            blockOfPart({ kind: "image", mediaType: "image/png", data: "AAAA" }),
            { type: "text", text: "b" },
          ],
        }),
      ],
      "m",
    );

    expect(contents[1]?.parts).toStrictEqual([
      { functionResponse: { name: "f", response: { output: "ab" } } },
    ]);
  });

  it("an empty result is an empty output, and an empty error an empty error", () => {
    const { contents } = conversationOf(
      [
        new AIMessage({ content: "", tool_calls: [call("f", "c1"), call("g", "c2")] }),
        new ToolMessage({ tool_call_id: "c1", content: "" }),
        new ToolMessage({ tool_call_id: "c2", content: "", status: "error" }),
      ],
      "m",
    );

    expect(contents[1]?.parts).toStrictEqual([
      { functionResponse: { name: "f", response: { output: "" } } },
      { functionResponse: { name: "g", response: { error: "" } } },
    ]);
  });
});

describe("#1518: a content block that is none Gemini reads", () => {
  it.each(["tool_use", "thinking", "redacted_thinking", "reasoning", "tool_call", "function_call"])(
    "a %s block of an assistant message is said by its calls: no part",
    (type) => {
      const { contents } = conversationOf(
        [
          new AIMessage({
            content: [
              { type, text: "x" },
              { type: "text", text: "kept" },
            ],
          }),
        ],
        "m",
      );

      expect(contents[0]?.parts).toStrictEqual([{ text: "kept" }]);
    },
  );

  it.each([
    ["a human", new HumanMessage({ content: [{ type: "weird" }] }), "user"],
    ["an assistant", new AIMessage({ content: [{ type: "weird" }] }), "assistant"],
    ["a system", new SystemMessage({ content: [{ type: "weird" }] }), "system"],
  ])(
    "a block of another type in %s message is refused, naming the type and who sent it",
    (_name, message, who) => {
      expect(failureOf(() => conversationOf([message], "m"))).toBe(
        `${who}: a Gemini request carries text and file parts only, not a "weird" part`,
      );
    },
  );

  it("the same of a tool result", () => {
    const messages = [
      new AIMessage({ content: "", tool_calls: [call("f", "c1")] }),
      new ToolMessage({ tool_call_id: "c1", content: [{ type: "weird" }] as never }),
    ];

    expect(failureOf(() => conversationOf(messages, "m"))).toBe(
      'tool: a Gemini request carries text and file parts only, not a "weird" part',
    );
  });

  it.each([
    ["a text block whose text is none", { type: "text", text: 5 }],
    ["a text block with no text", { type: "text" }],
    ["a block of another type that has a text", { type: "image_url", text: "x" }],
  ])("%s is refused", (_name, block) => {
    expect(
      failureOf(() => conversationOf([new HumanMessage({ content: [block] as never })], "m")),
    ).toContain("a Gemini request carries text and file parts only");
  });
});
