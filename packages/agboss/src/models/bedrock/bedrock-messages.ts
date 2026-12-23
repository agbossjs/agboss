import type {
  AIMessage,
  BaseMessage,
  MessageContent,
  ToolMessage,
} from "../../langchain-adapter/messages.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { partBlockOf } from "./bedrock-parts.js";
import type { WireBlock, WireMessage } from "./bedrock-types.js";

/**
 * The conversation as Converse reads it: system messages become the top-level `system`, a tool's result
 * rides in a user message's `toolResult` block (all of one assistant turn's results in one user message,
 * before any other block), consecutive messages of one role are one message, and an assistant message
 * begins with the `reasoningContent` blocks it came with — signature intact.
 */

/** What a conversation is on the wire: the system blocks and the messages. */
export interface Conversation {
  readonly system: readonly WireBlock[];
  readonly messages: readonly WireMessage[];
}

const unsupported = (provider: string, what: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({ message: `${provider}: the Bedrock driver cannot send ${what}` });

/** A text as the blocks it is: none for an empty one, which Converse refuses. */
const textBlocksOf = (text: string): WireBlock[] => (text === "" ? [] : [{ text }]);

const isThinking = (block: { readonly type: string }): boolean =>
  block.type === "thinking" || block.type === "redacted_thinking";

/** The blocks of a user's or a tool's content: text and file parts. */
function blocksOf(content: MessageContent, provider: string): WireBlock[] {
  if (typeof content === "string") return textBlocksOf(content);
  return content.flatMap((block): WireBlock[] => {
    const part = partBlockOf(block);
    if (part !== undefined) return [part];
    if (block.type === "text" && typeof block.text === "string") return textBlocksOf(block.text);
    throw unsupported(provider, `a "${block.type}" content block`);
  });
}

/** The thinking blocks of an assistant message's content, as Converse wants them back. */
function reasoningOf(content: MessageContent): WireBlock[] {
  if (typeof content === "string") return [];
  return content.flatMap((block): WireBlock[] => {
    if (block.type === "thinking" && typeof block.signature === "string")
      return [
        {
          reasoningContent: {
            reasoningText: {
              text: typeof block.thinking === "string" ? block.thinking : "",
              signature: block.signature,
            },
          },
        },
      ];
    if (block.type === "redacted_thinking" && typeof block.data === "string")
      return [{ reasoningContent: { redactedContent: block.data } }];
    return [];
  });
}

/** The text of an assistant message's content, its text blocks joined (a streamed answer arrives in pieces). */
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
    return { toolUse: { toolUseId: call.id, name: call.name, input: call.args } };
  });
}

function assistantMessageOf(message: AIMessage, provider: string): WireMessage {
  return {
    role: "assistant",
    content: [
      ...reasoningOf(message.content),
      ...assistantTextOf(message.content, provider),
      ...toolUsesOf(message, provider),
    ],
  };
}

/** A tool's result: its text as one text block, its files beside; an error says so. */
function toolResultOf(message: ToolMessage, provider: string): WireBlock {
  const content = blocksOf(message.content, provider);
  return {
    toolResult: {
      toolUseId: message.tool_call_id,
      // Converse refuses a result with no content: an empty text stands for it
      content: content.length === 0 ? [{ text: "(empty)" }] : content,
      ...(message.status === "error" ? { status: "error" } : {}),
    },
  };
}

function messageOf(message: BaseMessage, provider: string): WireMessage {
  switch (message.type) {
    case "human":
      return { role: "user", content: blocksOf(message.content, provider) };
    case "ai":
      return assistantMessageOf(message as AIMessage, provider);
    case "tool":
      return { role: "user", content: [toolResultOf(message as ToolMessage, provider)] };
    default:
      throw unsupported(provider, `a "${message.type}" message`);
  }
}

/** A user message's blocks with its tool results first: Converse reads them as the answer to the last tool calls. */
const resultsFirst = (blocks: readonly WireBlock[]): WireBlock[] => [
  ...blocks.filter((block) => "toolResult" in block),
  ...blocks.filter((block) => !("toolResult" in block)),
];

/** Messages with no content dropped, and the neighbours of one role joined. */
function joined(messages: readonly WireMessage[]): WireMessage[] {
  const merged: WireMessage[] = [];
  for (const message of messages) {
    if (message.content.length === 0) continue;
    const last = merged.at(-1);
    if (last?.role === message.role)
      merged[merged.length - 1] = {
        role: message.role,
        content: [...last.content, ...message.content],
      };
    else merged.push(message);
  }
  return merged.map((message) =>
    message.role === "user" ? { role: "user", content: resultsFirst(message.content) } : message,
  );
}

/** The system blocks and the messages of `messages`. */
export function conversationOf(messages: readonly BaseMessage[], provider: string): Conversation {
  const system = messages
    .filter((message) => message.type === "system")
    .flatMap((message) => blocksOf(message.content, provider));
  if (system.some((block) => !("text" in block)))
    throw unsupported(provider, "a file in the system prompt");
  const turns = messages
    .filter((message) => message.type !== "system")
    .map((message) => messageOf(message, provider));
  return { system, messages: joined(turns) };
}
