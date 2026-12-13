import { AIMessage, HumanMessage } from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { callUsageOf } from "../../../src/models/anthropic/anthropic-usage.js";
import { capabilitiesOf } from "../../../src/models/anthropic/anthropic-models.js";
import { ReasoningEffort } from "../../../src/models/index.js";
import { chatOn, fakeConnection, message, usageOf } from "./anthropic.fixture.js";

const answer = async (reply: Response): Promise<AIMessage> => {
  const { connection } = fakeConnection([reply]);
  return await chatOn(connection).invoke([new HumanMessage("hi")]);
};
const failure = async (reply: Response): Promise<string> => {
  const { connection } = fakeConnection([reply]);
  return await chatOn(connection)
    .invoke([new HumanMessage("hi")])
    .then(
      () => "no error",
      (error: unknown) => (error as Error).message,
    );
};
const text = (value: string) => ({ type: "text", text: value });

describe("#1517: the answer of a call that is not streamed, block by block", () => {
  it("is the text of its text blocks; a block that says it is text with no text, or has a text and is not, is none", async () => {
    const reply = await answer(
      message([
        text("a"),
        { type: "text", text: 5 },
        { type: "text" },
        { type: "weird", text: "no" },
        text("b"),
      ]),
    );

    expect(reply.content).toBe("ab");
  });

  it("calls tools by their blocks: all three fields, each refused when it is missing; a block of a kind it does not know is none", async () => {
    const call = (fields: object) =>
      failure(message([{ type: "tool_use", id: "t", name: "n", input: {}, ...fields }]));

    expect(await call({ id: undefined })).toContain("a tool call has no id, name or input");
    expect(await call({ name: undefined })).toContain("a tool call has no id, name or input");
    expect(await call({ input: "x" })).toContain("a tool call has no id, name or input");
    expect(await call({ input: null })).toContain("a tool call has no id, name or input");
    expect(await call({})).toBe("no error");
    const reply = await answer(message([{ type: "server_tool_use", id: 1 }, text("x")]));
    expect(reply.content).toBe("x");
    expect(reply.tool_calls).toEqual([]);
  });

  it("is a message with a model: a body of another type, none, or a model that is empty or no text is refused", async () => {
    expect(await failure(Response.json({ type: "error", error: {} }))).toContain(
      "its type is not message",
    );
    expect(await failure(Response.json(null))).toContain("its type is not message");
    expect(
      await failure(Response.json({ type: "message", model: "", content: [], usage: usageOf() })),
    ).toContain("names no model");
    expect(
      await failure(Response.json({ type: "message", model: 5, content: [], usage: usageOf() })),
    ).toContain("names no model");
  });

  it("with thinking is blocks: the thinking, then its text — and with no text, the thinking alone", async () => {
    const thinking = { type: "thinking", thinking: "t", signature: "S" };

    expect((await answer(message([thinking, text("done")]))).content).toEqual([
      thinking,
      { type: "text", text: "done" },
    ]);
    expect((await answer(message([thinking]))).content).toEqual([thinking]);
  });

  it("names the stop it was told, and the response's id when it has one", async () => {
    const reply = await answer(message([text("x")], { id: undefined }));

    expect(reply.response_metadata).not.toHaveProperty("id");
    for (const stop of ["constructor", "__proto__", "toString"]) {
      const metadata = (await answer(message([text("x")], { stop_reason: stop })))
        .response_metadata;
      expect(metadata).toMatchObject({ stop_reason: stop });
      expect(metadata).not.toHaveProperty("finish_reason");
    }
    expect(
      (await answer(message([text("x")], { stop_reason: 7 }))).response_metadata,
    ).not.toHaveProperty("stop_reason");
  });
});

describe("#1517: usage, field by field", () => {
  const refuse = (raw: unknown): string => {
    try {
      callUsageOf(raw, "anthropic-test");
    } catch (error) {
      return (error as Error).message;
    }
    return "no error";
  };

  it("says what is missing, and which field is no count", () => {
    expect(refuse(undefined)).toBe("anthropic-test: the response carries no usage");
    expect(refuse("x")).toBe("anthropic-test: the response carries no usage");
    expect(refuse({ input_tokens: 1.5, output_tokens: 1 })).toContain("usage.input_tokens");
    expect(
      refuse({
        input_tokens: 1,
        output_tokens: 1,
        cache_creation: { ephemeral_1h_input_tokens: "x" },
      }),
    ).toContain("usage.cache_creation.ephemeral_1h_input_tokens");
    expect(refuse({ input_tokens: 1, output_tokens: 1, cache_creation: "x" })).toBe("no error");
    expect(refuse({ input_tokens: 1, output_tokens: 1 })).toBe("no error");
  });
});

describe("#1517: the capabilities of an entry, effort by effort", () => {
  const efforts = (...levels: string[]) =>
    capabilitiesOf({
      id: "m",
      capabilities: {
        thinking: { supported: true },
        effort: Object.fromEntries(levels.map((level) => [level, { supported: true }])),
      },
    }).reasoning?.efforts;

  it("reads each level the API names: xhigh and max are each our top level", () => {
    expect(efforts("xhigh")).toEqual([ReasoningEffort.ExtraHigh]);
    expect(efforts("max")).toEqual([ReasoningEffort.ExtraHigh]);
    expect(efforts("low")).toEqual([ReasoningEffort.Low]);
    expect(efforts()).toEqual([]);
  });

  it("declares no reasoning for an entry that says nothing of thinking", () => {
    expect(
      capabilitiesOf({ id: "m", capabilities: { image_input: { supported: true } } }),
    ).not.toHaveProperty("reasoning");
    expect(
      capabilitiesOf({ id: "m", capabilities: { thinking: "yes" } }).reasoning,
    ).toBeUndefined();
  });
});
