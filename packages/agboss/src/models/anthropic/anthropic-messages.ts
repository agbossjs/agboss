import type {
  AIMessage,
  BaseMessage,
  MessageContent,
  ToolMessage,
} from "../../langchain-adapter/messages.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { partBlockOf } from "./anthropic-parts.js";
import type { WireBlock, WireTurn } from "./anthropic-types.js";

/**
 * The conversation as the API reads it: system messages become the top-level `system`, a tool's result
 * rides in a user turn's `tool_result` block (all of one assistant turn's results in one user turn,
 * before any other block), consecutive turns of one role are one turn, and an assistant turn begins
 * with the `thinking` blocks it came with — signature intact.
 */

/** What a conversation is on the wire: the system blocks and the turns. */
export interface Conversation {
  readonly system: readonly WireBlock[];
  readonly turns: readonly WireTurn[];
}

const unsupported = (provider: string, what: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({
    message: `${provider}: the Anthropic driver cannot send ${what}`,
  });

/** A text as the blocks it is: none for an empty one, which the API refuses. */
const textBlocksOf = (text: string): WireBlock[] => (text === "" ? [] : [{ type: "text", text }]);

const isThinking = (block: { readonly type: string }): boolean =>
  block.type === "thinking" || block.type === "redacted_thinking";

/** The blocks of a user's or a tool's content: text (never an empty one: the API refuses it) and file parts. */
function blocksOf(content: MessageContent, provider: string): WireBlock[] {
  if (typeof content === "string") return textBlocksOf(content);
  return content.flatMap((block): WireBlock[] => {
    const part = partBlockOf(block);
    if (part !== undefined) return [part];
    if (block.type === "text" && typeof block.text === "string") return textBlocksOf(block.text);
    throw unsupported(provider, `a "${block.type}" content block`);
  });
}

/** The thinking blocks of an assistant message's content, as the API wants them back. */
function thinkingOf(content: MessageContent): WireBlock[] {
  if (typeof content === "string") return [];
  return content.flatMap((block): WireBlock[] => {
    if (block.type === "thinking" && typeof block.signature === "string")
      return [
        {
          type: "thinking",
          thinking: typeof block.thinking === "string" ? block.thinking : "",
          signature: block.signature,
        },
      ];
    if (block.type === "redacted_thinking" && typeof block.data === "string")
      return [{ type: "redacted_thinking", data: block.data }];
    return [];
  });
}

/** The text of an assistant message's content, its text blocks joined (a streamed answer arrives in pieces); thinking is read apart. */
function assistantTextOf(content: MessageContent, provider: string): WireBlock[] {
  if (typeof content === "string") return textBlocksOf(content);
  const texts = content
    .filter((block) => !isThinking(block))
    .map((block) => {
      if (block.type === "text" && typeof block.text === "string") return block.text;
      throw unsupported(provider, `a "${block.type}" content block of an assistant message`);
    });
  return textBlocksOf(texts.join(""));
}

function toolUsesOf(message: AIMessage, provider: string): WireBlock[] {
  return (message.tool_calls ?? []).map((call) => {
    if (call.id === undefined || call.id === "")
      throw unsupported(provider, "a tool call without an id");
    return { type: "tool_use", id: call.id, name: call.name, input: call.args };
  });
}

function assistantTurnOf(message: AIMessage, provider: string): WireTurn {
  return {
    role: "assistant",
    content: [
      ...thinkingOf(message.content),
      ...assistantTextOf(message.content, provider),
      ...toolUsesOf(message, provider),
    ],
  };
}

function toolResultOf(message: ToolMessage, provider: string): WireBlock {
  const content = blocksOf(message.content, provider);
  const only = content.length === 1 ? content[0] : undefined;
  const body =
    only?.type === "text" ? { content: String(only.text) } : content.length > 0 ? { content } : {};
  return {
    type: "tool_result",
    tool_use_id: message.tool_call_id,
    ...body,
    ...(message.status === "error" ? { is_error: true } : {}),
  };
}

function turnOf(message: BaseMessage, provider: string): WireTurn {
  switch (message.type) {
    case "human":
      return { role: "user", content: blocksOf(message.content, provider) };
    case "ai":
      return assistantTurnOf(message as AIMessage, provider);
    case "tool":
      return { role: "user", content: [toolResultOf(message as ToolMessage, provider)] };
    default:
      throw unsupported(provider, `a "${message.type}" message`);
  }
}

/** A user turn's blocks with its tool results first: the API reads them as the answer to the last tool calls. */
const resultsFirst = (blocks: readonly WireBlock[]): WireBlock[] => [
  ...blocks.filter((block) => block.type === "tool_result"),
  ...blocks.filter((block) => block.type !== "tool_result"),
];

/** Turns with no content dropped, and the neighbours of one role joined. */
function joined(turns: readonly WireTurn[]): WireTurn[] {
  const merged: WireTurn[] = [];
  for (const turn of turns) {
    if (turn.content.length === 0) continue;
    const last = merged.at(-1);
    if (last?.role === turn.role)
      merged[merged.length - 1] = { role: turn.role, content: [...last.content, ...turn.content] };
    else merged.push(turn);
  }
  return merged.map((turn) =>
    turn.role === "user" ? { role: "user", content: resultsFirst(turn.content) } : turn,
  );
}

/** The system blocks and the turns of `messages`. */
export function conversationOf(messages: readonly BaseMessage[], provider: string): Conversation {
  const system = messages
    .filter((message) => message.type === "system")
    .flatMap((message) => blocksOf(message.content, provider));
  if (system.some((block) => block.type !== "text"))
    throw unsupported(provider, "a file in the system prompt");
  const turns = messages
    .filter((message) => message.type !== "system")
    .map((message) => turnOf(message, provider));
  return { system, turns: joined(turns) };
}
