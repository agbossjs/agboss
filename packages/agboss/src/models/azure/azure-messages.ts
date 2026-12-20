import type {
  AIMessage,
  BaseMessage,
  MessageContent,
  ToolMessage,
} from "../../langchain-adapter/messages.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { PART_BLOCK_TYPE } from "../content.js";
import type { WireContentPart, WireMessage } from "../wire.js";

/**
 * The conversation as the Chat Completions API reads it (#1618): LangChain's messages as `system`,
 * `user`, `assistant` (its tool calls with their arguments as JSON text) and `tool` messages. A file part
 * stays the framework's `agboss_part` block: `toWireRequest` writes it as the wire has it (`image_url`,
 * `file`, `input_audio`), the one place that does for every provider.
 */

/** One message as the API takes it. */
export interface ChatMessage extends WireMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content?: string | readonly WireContentPart[] | null;
  readonly tool_calls?: readonly Readonly<Record<string, unknown>>[];
  readonly tool_call_id?: string;
}

const unsupported = (provider: string, what: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({
    message: `${provider}: the Azure OpenAI driver cannot send ${what}`,
  });

/** The text of a content that must be text alone. */
function textOf(content: MessageContent, provider: string, where: string): string {
  if (typeof content === "string") return content;
  return content
    .map((block) => {
      if (block.type === "text" && typeof block.text === "string") return block.text;
      throw unsupported(provider, `a "${block.type}" content block of ${where}`);
    })
    .join("");
}

/** A user's content: a text, or blocks of text and file parts. */
function userContentOf(content: MessageContent, provider: string): ChatMessage["content"] {
  if (typeof content === "string") return content;
  return content.map((block) => {
    if (block.type === PART_BLOCK_TYPE) return block;
    if (block.type === "text" && typeof block.text === "string")
      return { type: "text", text: block.text };
    throw unsupported(provider, `a "${block.type}" content block`);
  });
}

function assistantOf(message: AIMessage, provider: string): ChatMessage {
  const text = textOf(
    typeof message.content === "string"
      ? message.content
      : message.content.filter((block) => block.type !== "thinking" && block.type !== "reasoning"),
    provider,
    "an assistant message",
  );
  const calls = (message.tool_calls ?? []).map((call) => {
    if (call.id === undefined || call.id === "")
      throw unsupported(provider, "a tool call without an id");
    return {
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    };
  });
  return {
    role: "assistant",
    content: text === "" && calls.length > 0 ? null : text,
    ...(calls.length === 0 ? {} : { tool_calls: calls }),
  };
}

function messageOf(message: BaseMessage, provider: string): ChatMessage {
  switch (message.type) {
    case "system":
      return { role: "system", content: textOf(message.content, provider, "the system prompt") };
    case "human":
      return { role: "user", content: userContentOf(message.content, provider) };
    case "ai":
      return assistantOf(message as AIMessage, provider);
    case "tool":
      return {
        role: "tool",
        tool_call_id: (message as ToolMessage).tool_call_id,
        content: textOf(message.content, provider, "a tool result"),
      };
    default:
      throw unsupported(provider, `a "${message.type}" message`);
  }
}

/** The messages of a conversation, in order. */
export const chatMessagesOf = (
  messages: readonly BaseMessage[],
  provider: string,
): readonly ChatMessage[] => messages.map((message) => messageOf(message, provider));
