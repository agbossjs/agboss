import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import {
  cacheControlOf,
  MAX_BREAKPOINTS,
  withBreakpoints,
} from "../../../src/models/anthropic/anthropic-cache-plan.js";
import type { MessagesBody } from "../../../src/models/anthropic/anthropic-types.js";
import { messagesBodyOf, type WireInput } from "../../../src/models/anthropic/anthropic-wire.js";
import { CachedPart, CacheRetention, PromptCaching, Reasoning } from "../../../src/models/index.js";

const tool = (name: string) => ({
  type: "function" as const,
  function: { name, description: name, parameters: { type: "object", properties: {} } },
});

/** `loops` rounds of a user turn, an assistant turn that calls a tool, and its result. */
function conversation(loops: number): WireInput["messages"] {
  const messages: WireInput["messages"][number][] = [
    new SystemMessage("rules"),
    new HumanMessage("go"),
  ];
  for (let step = 0; step < loops; step++) {
    messages.push(
      new AIMessage({
        content: `step ${String(step)}`,
        tool_calls: [{ id: `t${String(step)}`, name: "a", args: {}, type: "tool_call" }],
      }),
      new ToolMessage({ content: `r${String(step)}`, tool_call_id: `t${String(step)}` }),
    );
  }
  return messages;
}

const wire = (
  messages: WireInput["messages"],
  promptCaching: PromptCaching,
  more: Partial<WireInput> = {},
): MessagesBody =>
  messagesBodyOf({
    provider: "p",
    model: "m",
    maxTokens: 100,
    temperature: 0,
    reasoning: Reasoning.off(),
    promptCaching,
    messages,
    tools: [tool("b"), tool("a")],
    binding: {},
    stream: false,
    ...more,
  });

const markersOf = (body: MessagesBody): string[] => {
  const found: string[] = [];
  for (const t of body.tools ?? []) if (t.cache_control !== undefined) found.push(`tool:${t.name}`);
  for (const b of body.system ?? []) if (b.cache_control !== undefined) found.push("system");
  body.messages.forEach((turn, at) => {
    for (const b of turn.content)
      if (b.cache_control !== undefined) found.push(`turn:${String(at)}:${b.type}`);
  });
  return found;
};

describe("#1517 AC1: the cache planner", () => {
  it("marks the last tool, the system, the penultimate assistant turn and the newest turn", () => {
    const body = wire(conversation(3), PromptCaching.on());

    // tools are sorted: the last is `b`; turns: 0 user, 1 asst, 2 results, 3 asst, 4 results, 5 asst, 6 results
    expect(markersOf(body)).toEqual(["tool:b", "system", "turn:5:tool_use", "turn:6:tool_result"]);
    expect(body.messages[6]?.content[0]?.cache_control).toEqual({ type: "ephemeral" });
  });

  it("never carries more than four markers across a 15-turn loop, at every step of it", () => {
    for (let loops = 0; loops <= 15; loops++) {
      const found = markersOf(
        wire(conversation(loops), PromptCaching.on({ retention: CacheRetention.OneHour })),
      );
      expect(found.length).toBeLessThanOrEqual(MAX_BREAKPOINTS);
      expect(found.length).toBe(loops === 0 ? 3 : 4);
    }
  });

  it("an hour's retention is ttl 1h on every marker, five minutes none", () => {
    const hour = wire(conversation(1), PromptCaching.on({ retention: CacheRetention.OneHour }));
    const five = wire(conversation(1), PromptCaching.on());

    expect(hour.tools?.at(-1)?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(hour.system?.[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(five.system?.[0]?.cache_control).toEqual({ type: "ephemeral" });
    expect(cacheControlOf(CacheRetention.OneHour)).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  it("a day is more than the API keeps: refused", () => {
    expect(() => cacheControlOf(CacheRetention.OneDay)).toThrow(ConfigError.PromptCaching);
  });

  it("marks only the parts asked for, and none when caching is off", () => {
    const only = (part: CachedPart) =>
      markersOf(wire(conversation(2), PromptCaching.on({ cachedParts: [part] })));

    expect(only(CachedPart.Tools)).toEqual(["tool:b"]);
    expect(only(CachedPart.SystemPrompt)).toEqual(["system"]);
    expect(only(CachedPart.History)).toEqual(["turn:3:tool_use", "turn:4:tool_result"]);
    expect(markersOf(wire(conversation(2), PromptCaching.off()))).toEqual([]);
  });

  it("marks what exists: no tools, no system, a first turn alone", () => {
    const body = wire([new HumanMessage("only")], PromptCaching.on(), { tools: [] });

    expect(markersOf(body)).toEqual(["turn:0:text"]);
    expect(markersOf(wire([], PromptCaching.on(), { tools: [] }))).toEqual([]);
  });

  it("puts a marker on a block that can carry it, never on a thinking block or an empty text", () => {
    const body = withBreakpoints(
      {
        model: "m",
        max_tokens: 1,
        messages: [
          {
            role: "assistant",
            content: [
              { type: "text", text: "x" },
              { type: "thinking", thinking: "", signature: "s" },
            ],
          },
          { role: "user", content: [{ type: "text", text: "" }] },
        ],
        system: [{ type: "text", text: "" }],
      },
      PromptCaching.on(),
    );

    expect(body.messages[0]?.content).toEqual([
      { type: "text", text: "x", cache_control: { type: "ephemeral" } },
      { type: "thinking", thinking: "", signature: "s" },
    ]);
    expect(body.messages[1]?.content).toEqual([{ type: "text", text: "" }]);
    expect(body.system).toEqual([{ type: "text", text: "" }]);
  });
});
