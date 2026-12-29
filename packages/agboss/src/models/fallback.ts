import {
  AIMessage,
  AIMessageChunk,
  type BaseMessage,
  type MessageContent,
} from "../langchain-adapter/messages.js";
import { costOf, extractTokenUsage } from "../finops/usage.js";
import { FALLBACK_MARK, isRecord, RETRIED, retriedSpendsOf } from "../finops/fallback-mark.js";
import { HOUR_PRICE, hasHourPrice, oneHourWritesOf } from "../finops/one-hour-writes.js";
import { isThinking } from "./content.js";
import { priceOf, type ModelPrice } from "./cost.js";
import type { EarlierShare, FallbackServer } from "./transport/stream-partial.js";

/**
 * `fields` without those set to `undefined`: a config or a message takes a field that is absent, and
 * one that is `undefined` is not the same value (a key that is present, a `"id" in message`).
 */
export function presentFields<T extends Record<string, unknown>>(
  fields: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

/** The mark: who served, whether its table priced it, what providers before it spent (#1399). */
const markOf = (server: FallbackServer, earlier: readonly EarlierShare[], isPriced: boolean) => ({
  provider: server.provider,
  model: server.model,
  ...(earlier.length === 0 ? {} : { earlier }),
  priced: isPriced,
  ...(server.cost === undefined ? { unpriced: true } : {}),
});

/**
 * What an answer costs by a fallback's `price`, or the field it lacks for it: that call is refused where it is
 * recorded, as a primary's is, so the answer keeps its tokens until then.
 */
function costBy(
  price: ModelPrice,
  message: AIMessage,
): { readonly cost?: number; readonly missing?: string } {
  const tokens = extractTokenUsage(message);
  const hourWrites = oneHourWritesOf(message, tokens);
  return hourWrites > 0 && !hasHourPrice(price)
    ? { missing: HOUR_PRICE }
    : { cost: costOf(tokens, price, hourWrites) };
}

/**
 * A fallback's answer (#202, moved to the chat model by #385): marked in its `usage` with the
 * model that served it and, for a fallback with a price table, its cost by that table — so the
 * call is accounted under the fallback's model and prices, never the primary's.
 */
export function markedFallbackMessage(
  message: BaseMessage,
  server: FallbackServer,
  earlier: readonly EarlierShare[] = [],
): BaseMessage {
  if (!(message instanceof AIMessage)) return message;
  const { model, cost } = server;
  // the attempts of the fallback itself that were billed and made again are its shares, at its prices
  const metadata = Object.fromEntries(
    Object.entries(message.response_metadata).filter(([key]) => key !== RETRIED),
  );
  const shares = [
    ...earlier,
    ...retriedSpendsOf(message.response_metadata).map((reported) => ({
      server,
      reported,
      chars: 0,
    })),
  ];
  const usage = isRecord(metadata.usage) ? metadata.usage : {};
  const price = cost === undefined ? undefined : priceOf(cost, model);
  const { missing, ...priced } = price === undefined ? {} : costBy(price, message);
  const marked = {
    ...usage,
    ...priced,
    [FALLBACK_MARK]: {
      ...markOf(server, shares, "cost" in priced),
      ...(missing === undefined ? {} : { missing }),
    },
  };
  return new AIMessage({
    content: message.content,
    tool_calls: message.tool_calls ?? [],
    invalid_tool_calls: message.invalid_tool_calls ?? [],
    ...presentFields({
      additional_kwargs: message.additional_kwargs,
      usage_metadata: message.usage_metadata,
      id: message.id,
    }),
    response_metadata: { ...metadata, usage: marked },
  });
}

/**
 * `thinking` and `redacted_thinking` blocks mean something only to the API that wrote them: it checks their
 * signature. Several dialects write blocks of this shape (Anthropic's, Bedrock's), so a block of a model with a
 * fallback chain names its `writer`, the dialect it came from. A conversation is sent to a dialect with the blocks
 * that dialect wrote and no others; the answer text, tool calls and usage of every message stay.
 */

function thinkingOnlyOf(dialect: string | undefined, content: MessageContent): MessageContent {
  if (typeof content === "string") return content;
  const kept = content.filter(
    (block) => !isThinking(block) || (dialect !== undefined && block.writer === dialect),
  );
  return kept.length === content.length ? content : kept;
}

/** The answer of a model of `dialect`, each of its thinking blocks naming that dialect as its `writer`. */
export function writtenBy<T extends BaseMessage>(message: T, dialect: string | undefined): T;
export function writtenBy(message: BaseMessage, dialect: string | undefined): BaseMessage {
  const { content } = message;
  if (dialect === undefined || typeof content === "string" || !content.some(isThinking))
    return message;
  if (!AIMessage.isInstance(message)) return message;
  const fields = {
    content: content.map((block) => (isThinking(block) ? { ...block, writer: dialect } : block)),
    tool_calls: message.tool_calls ?? [],
    invalid_tool_calls: message.invalid_tool_calls ?? [],
    response_metadata: message.response_metadata,
    ...presentFields({
      additional_kwargs: message.additional_kwargs,
      usage_metadata: message.usage_metadata,
      id: message.id,
    }),
  };
  return AIMessageChunk.isInstance(message) ? new AIMessageChunk(fields) : new AIMessage(fields);
}

/** `messages` as a model of `dialect` may be sent them: the thinking another dialect wrote is left out. */
export function messagesForDialect(
  messages: BaseMessage[],
  dialect: string | undefined,
): BaseMessage[] {
  return messages.map((message) => {
    if (!AIMessage.isInstance(message)) return message;
    const content = thinkingOnlyOf(dialect, message.content);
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
