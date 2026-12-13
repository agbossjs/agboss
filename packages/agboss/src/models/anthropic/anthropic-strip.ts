import { presentFields } from "../fallback.js";
import { AIMessage, type BaseMessage, type MessageContent } from "@langchain/core/messages";

/**
 * Anthropic's `thinking` and `redacted_thinking` blocks mean something to Anthropic alone: their signature
 * is checked by the API that wrote it. A conversation that goes to any other dialect — a fallback that took
 * over mid-turn — is sent without them, and the answer text, tool calls and usage of every message stay.
 */

/** The dialect whose own blocks these are. */
export const ANTHROPIC_DIALECT = "anthropic";

const isThinking = (block: { readonly type: string }): boolean =>
  block.type === "thinking" || block.type === "redacted_thinking";

function withoutThinking(content: MessageContent): MessageContent {
  if (typeof content === "string") return content;
  const kept = content.filter((block) => !isThinking(block));
  return kept.length === content.length ? content : kept;
}

/** `messages` as a model of `dialect` may be sent them: another dialect's signed blocks are left out. */
export function messagesForDialect(
  messages: BaseMessage[],
  dialect: string | undefined,
): BaseMessage[] {
  if (dialect === ANTHROPIC_DIALECT) return messages;
  return messages.map((message) => {
    if (!AIMessage.isInstance(message)) return message;
    const content = withoutThinking(message.content);
    if (content === message.content) return message;
    return new AIMessage({
      content,
      tool_calls: message.tool_calls ?? [],
      response_metadata: message.response_metadata,
      ...presentFields({
        additional_kwargs: message.additional_kwargs,
        usage_metadata: message.usage_metadata,
        id: message.id,
      }),
    });
  });
}
