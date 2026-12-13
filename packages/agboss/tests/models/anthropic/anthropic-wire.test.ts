import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { messagesBodyOf, type WireInput } from "../../../src/models/anthropic/anthropic-wire.js";
import { toolChoiceOf } from "../../../src/models/anthropic/anthropic-tools.js";
import { PromptCaching, Reasoning, ReasoningEffort } from "../../../src/models/index.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";

const tool = (name: string, description = `${name} tool`) => ({
  type: "function" as const,
  function: {
    name,
    description,
    parameters: { $schema: "x", type: "object", properties: { q: { type: "string" } } },
  },
});

const input = (messages: WireInput["messages"], more: Partial<WireInput> = {}): WireInput => ({
  provider: "anthropic-test",
  model: "claude-test-1",
  maxTokens: 2000,
  temperature: 0.2,
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
  messages,
  tools: [],
  binding: {},
  stream: false,
  ...more,
});

describe("#1517: the request body", () => {
  it("puts the system prompt apart, the turns in order, and a plain body when nothing else is asked", () => {
    const body = messagesBodyOf(
      input([new SystemMessage("be brief"), new HumanMessage("hi"), new AIMessage("hello")]),
    );

    expect(body).toEqual({
      model: "claude-test-1",
      max_tokens: 2000,
      temperature: 0.2,
      system: [{ type: "text", text: "be brief" }],
      messages: [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "assistant", content: [{ type: "text", text: "hello" }] },
      ],
    });
  });

  it("asks for a stream only when it streams, and sorts the tools by name without $schema", () => {
    const body = messagesBodyOf(
      input([new HumanMessage("hi")], { stream: true, tools: [tool("zeta"), tool("alpha")] }),
    );

    expect(body.stream).toBe(true);
    expect(body.tools?.map((t) => t.name)).toEqual(["alpha", "zeta"]);
    expect(body.tools?.[0]).toEqual({
      name: "alpha",
      description: "alpha tool",
      input_schema: { type: "object", properties: { q: { type: "string" } } },
    });
    expect(body.tool_choice).toBeUndefined();
  });

  it("writes tool calls as tool_use and their results as one user turn, results first", () => {
    const body = messagesBodyOf(
      input([
        new HumanMessage("go"),
        new AIMessage({
          content: "calling",
          tool_calls: [
            { id: "t1", name: "alpha", args: { q: "a" }, type: "tool_call" },
            { id: "t2", name: "zeta", args: {}, type: "tool_call" },
          ],
        }),
        new ToolMessage({ content: "A", tool_call_id: "t1" }),
        new ToolMessage({ content: "boom", tool_call_id: "t2", status: "error" }),
        new HumanMessage("thanks"),
      ]),
    );

    expect(body.messages[1]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "calling" },
        { type: "tool_use", id: "t1", name: "alpha", input: { q: "a" } },
        { type: "tool_use", id: "t2", name: "zeta", input: {} },
      ],
    });
    expect(body.messages).toHaveLength(3);
    expect(body.messages[2]).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "t1", content: "A" },
        { type: "tool_result", tool_use_id: "t2", content: "boom", is_error: true },
        { type: "text", text: "thanks" },
      ],
    });
  });

  it("drops an empty assistant turn and joins the neighbours it leaves", () => {
    const body = messagesBodyOf(
      input([new HumanMessage("a"), new AIMessage(""), new HumanMessage("b")]),
    );

    expect(body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      },
    ]);
  });

  it("joins the text blocks of a streamed answer and leaves out empty ones", () => {
    const body = messagesBodyOf(
      input([
        new HumanMessage([
          { type: "text", text: "" },
          { type: "text", text: "q" },
        ]),
        new AIMessage({
          content: [
            { type: "text", text: "ab" },
            { type: "text", text: "cd" },
          ],
        }),
      ]),
    );

    expect(body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "q" }] },
      { role: "assistant", content: [{ type: "text", text: "abcd" }] },
    ]);
  });

  it("sends a tool result with files as blocks, and one with no content with none", () => {
    const body = messagesBodyOf(
      input([
        new HumanMessage("go"),
        new AIMessage({
          content: "",
          tool_calls: [
            { id: "t1", name: "a", args: {}, type: "tool_call" },
            { id: "t2", name: "b", args: {}, type: "tool_call" },
          ],
        }),
        new ToolMessage({
          content: [
            { type: "text", text: "see" },
            { type: "agboss_part", kind: "image", mediaType: "image/png", data: "AAAA" },
          ],
          tool_call_id: "t1",
        }),
        new ToolMessage({ content: "", tool_call_id: "t2" }),
      ]),
    );

    expect(body.messages[2]?.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "t1",
        content: [
          { type: "text", text: "see" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
        ],
      },
      { type: "tool_result", tool_use_id: "t2" },
    ]);
  });

  it("refuses what it cannot carry, saying what", () => {
    const refuse = (messages: WireInput["messages"]): string => {
      try {
        messagesBodyOf(input(messages));
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError.ModelProvider);
        return (error as Error).message;
      }
      return "no error";
    };

    expect(refuse([new HumanMessage([{ type: "video_url", video_url: "x" }])])).toContain(
      'a "video_url" content block',
    );
    expect(
      refuse([
        new HumanMessage("a"),
        new AIMessage({ content: "", tool_calls: [{ name: "a", args: {}, type: "tool_call" }] }),
      ]),
    ).toContain("a tool call without an id");
    expect(
      refuse([
        new SystemMessage([
          { type: "agboss_part", kind: "image", mediaType: "image/png", data: "A" },
        ]),
      ]),
    ).toContain("a file in the system prompt");
    expect(refuse([{ type: "function", content: "x" } as never])).toContain('a "function" message');
  });
});

describe("#1517: tool choice", () => {
  it("maps the binding: nothing for auto, none, any, a named tool, and one call at a time", () => {
    expect(toolChoiceOf({})).toBeUndefined();
    expect(toolChoiceOf({ tool_choice: "auto" })).toBeUndefined();
    expect(toolChoiceOf({ tool_choice: "none" })).toEqual({ type: "none" });
    expect(toolChoiceOf({ tool_choice: "required" })).toEqual({ type: "any" });
    expect(toolChoiceOf({ tool_choice: "any" })).toEqual({ type: "any" });
    expect(toolChoiceOf({ tool_choice: "answer-x" })).toEqual({ type: "tool", name: "answer-x" });
    expect(toolChoiceOf({ tool_choice: { weird: true } })).toBeUndefined();
    expect(toolChoiceOf({ parallel_tool_calls: true })).toBeUndefined();
    expect(toolChoiceOf({ parallel_tool_calls: false })).toEqual({
      type: "auto",
      disable_parallel_tool_use: true,
    });
    expect(toolChoiceOf({ tool_choice: "any", parallel_tool_calls: false })).toEqual({
      type: "any",
      disable_parallel_tool_use: true,
    });
    expect(toolChoiceOf({ tool_choice: "none", parallel_tool_calls: false })).toEqual({
      type: "none",
    });
  });

  it("sends tool_choice only with tools", () => {
    const messages = [new HumanMessage("x")];
    const bound = { binding: { parallel_tool_calls: false } };

    expect(messagesBodyOf(input(messages, bound)).tool_choice).toBeUndefined();
    expect(messagesBodyOf(input(messages, { ...bound, tools: [tool("a")] })).tool_choice).toEqual({
      type: "auto",
      disable_parallel_tool_use: true,
    });
  });
});

describe("#1517 AC2: reasoning on the wire", () => {
  const messages = [new HumanMessage("think")];

  it("a budget is enabled thinking, paid on top of maxTokens, with no temperature", () => {
    const body = messagesBodyOf(
      input(messages, { reasoning: Reasoning.on({ budget: { tokens: 4000 } }) }),
    );

    expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 4000 });
    expect(body.max_tokens).toBe(6000);
    expect(body.output_config).toBeUndefined();
    expect(body).not.toHaveProperty("temperature");
  });

  it("an effort alone is adaptive thinking: maxTokens as it is, xhigh as the API's max", () => {
    const wire = (effort: ReasoningEffort) =>
      messagesBodyOf(input(messages, { reasoning: Reasoning.on({ effort }) }));

    expect(wire(ReasoningEffort.ExtraHigh)).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: "max" },
      max_tokens: 2000,
    });
    expect(wire(ReasoningEffort.Minimal).output_config).toEqual({ effort: "low" });
    expect(wire(ReasoningEffort.Low).output_config).toEqual({ effort: "low" });
    expect(wire(ReasoningEffort.Medium).output_config).toEqual({ effort: "medium" });
    expect(wire(ReasoningEffort.High).output_config).toEqual({ effort: "high" });
    expect(wire(ReasoningEffort.High)).not.toHaveProperty("temperature");
  });

  it("refuses a budget under the API's minimum and a budget with an effort", () => {
    const refuse = (reasoning: ReturnType<typeof Reasoning.on>): string => {
      try {
        messagesBodyOf(input(messages, { reasoning }));
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError.Reasoning);
        return (error as Error).message;
      }
      return "no error";
    };

    expect(refuse(Reasoning.on({ budget: { tokens: 1023 } }))).toContain(
      "1024 tokens or more, got 1023",
    );
    expect(
      messagesBodyOf(input(messages, { reasoning: Reasoning.on({ budget: { tokens: 1024 } }) }))
        .max_tokens,
    ).toBe(3024);
    expect(
      refuse(Reasoning.on({ budget: { tokens: 2000 }, effort: ReasoningEffort.Low })),
    ).toContain("a thinking budget or an effort, not both");
  });

  it("continues a tool turn another provider began without thinking, and a signed one with it", () => {
    const calls = [{ id: "t1", name: "a", args: {}, type: "tool_call" as const }];
    const results = new ToolMessage({ content: "r", tool_call_id: "t1" });
    const reasoning = Reasoning.on({ budget: { tokens: 2000 } });
    const unsigned = messagesBodyOf(
      input([new HumanMessage("go"), new AIMessage({ content: "", tool_calls: calls }), results], {
        reasoning,
      }),
    );
    const signed = messagesBodyOf(
      input(
        [
          new HumanMessage("go"),
          new AIMessage({
            content: [{ type: "redacted_thinking", data: "Zm9v" }],
            tool_calls: calls,
          }),
          results,
        ],
        { reasoning },
      ),
    );

    expect(unsigned).not.toHaveProperty("thinking");
    expect(unsigned.max_tokens).toBe(2000);
    expect(unsigned.temperature).toBe(0.2);
    expect(signed.thinking).toEqual({ type: "enabled", budget_tokens: 2000 });
    expect(signed.max_tokens).toBe(4000);
    // a user turn that is no tool result, or a turn after none, is no tool turn in progress
    const plain = messagesBodyOf(
      input([new HumanMessage("a"), new AIMessage("b"), new HumanMessage("c")], { reasoning }),
    );
    expect(plain.thinking).toBeDefined();
    const first = messagesBodyOf(input([results], { reasoning }));
    expect(first.thinking).toBeDefined();
    const afterUser = messagesBodyOf(input([new HumanMessage("a"), results], { reasoning }));
    expect(afterUser.thinking).toBeDefined();
  });

  it("sends the signed thinking blocks first, signature intact, and drops an unsigned one", () => {
    const body = messagesBodyOf(
      input([
        new HumanMessage("a"),
        new AIMessage({
          content: [
            { type: "text", text: "answer" },
            { type: "thinking", thinking: "hmm", signature: "SIG", index: 0 },
            { type: "thinking", signature: "OMITTED" },
            { type: "thinking", thinking: "never signed" },
            { type: "redacted_thinking", data: "ENC" },
            { type: "redacted_thinking" },
          ],
        }),
      ]),
    );

    expect(body.messages[1]?.content).toEqual([
      { type: "thinking", thinking: "hmm", signature: "SIG" },
      { type: "thinking", thinking: "", signature: "OMITTED" },
      { type: "redacted_thinking", data: "ENC" },
      { type: "text", text: "answer" },
    ]);
  });
});
