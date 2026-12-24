import { AIMessage, type BaseMessage, type MessageContent } from "../langchain-adapter/messages.js";
import { costOf, extractTokenUsage } from "../finops/usage.js";
import { FALLBACK_MARK, isRecord, RETRIED, retriedSpendsOf } from "../finops/fallback-mark.js";
import { HOUR_PRICE, hasHourPrice, oneHourWritesOf } from "../finops/one-hour-writes.js";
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
 * Anthropic's `thinking` and `redacted_thinking` blocks mean something to Anthropic alone: their signature
 * is checked by the API that wrote it. A conversation that goes to any other dialect — a fallback that took
 * over mid-turn — is sent without them, and the answer text, tool calls and usage of every message stay.
 */

/** The dialect whose own blocks these are (`AnthropicDriver`'s). */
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
