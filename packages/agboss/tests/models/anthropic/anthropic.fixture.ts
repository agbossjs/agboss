import { AnthropicChatModel } from "../../../src/models/anthropic/anthropic-chat-model.js";
import type { ProviderConnection } from "../../../src/models/handler.js";
import { PromptCaching, Reasoning } from "../../../src/models/index.js";
import type { ModelPrice } from "../../../src/models/cost.js";
import { usd } from "../../../src/units/index.js";

/** Test doubles of Anthropic's API: its events, its answers, a connection that records what it was sent. */

export const MODEL = "claude-test-1";
export const SNAPSHOT = "claude-test-1-20260101";

/** A request body read as the nested JSON it is: any key is one more level. */
export interface Json {
  [key: string]: Json;
}

/** A request the fake API got. */
export interface Sent {
  readonly url: string;
  readonly method: string | undefined;
  readonly signal: AbortSignal | null | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Json;
}

export const usageOf = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  input_tokens: 10,
  output_tokens: 1,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  ...fields,
});

export const START = (usage: Record<string, unknown> = usageOf(), model = SNAPSHOT): object => ({
  type: "message_start",
  message: { id: "msg_1", type: "message", role: "assistant", model, content: [], usage },
});

export const textEvents = (...pieces: string[]): object[] => [
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  ...pieces.map((text) => ({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text },
  })),
  { type: "content_block_stop", index: 0 },
];

export const toolEvents = (
  index: number,
  id: string,
  name: string,
  ...json: string[]
): object[] => [
  { type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } },
  ...json.map((partial_json) => ({
    type: "content_block_delta",
    index,
    delta: { type: "input_json_delta", partial_json },
  })),
  { type: "content_block_stop", index },
];

export const thinkingEvents = (index: number, thinking: string, signature: string): object[] => [
  { type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } },
  { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking } },
  { type: "content_block_delta", index, delta: { type: "signature_delta", signature } },
  { type: "content_block_stop", index },
];

export const END = (
  stop = "end_turn",
  usage: Record<string, unknown> = { output_tokens: 7 },
): object[] => [
  { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage },
  { type: "message_stop" },
];

/** A stream of events as the API sends them. */
export const stream = (events: readonly object[]): Response =>
  new Response(
    events
      .map(
        (event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

/** A whole message as the API answers a call that is not streamed. */
export const message = (
  content: readonly object[],
  fields: Record<string, unknown> = {},
): Response =>
  Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: SNAPSHOT,
    content,
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: usageOf({ output_tokens: 5 }),
    ...fields,
  });

export const apiError = (
  status: number,
  type: string,
  headers: Record<string, string> = {},
): Response =>
  Response.json({ type: "error", error: { type, message: `${type}!` } }, { status, headers });

/** A connection whose `fetch` answers `replies` in order (the last repeats) and records every request. */
export function fakeConnection(
  replies: readonly (Response | (() => Response))[],
  send?: (replies: readonly (Response | (() => Response))[]) => void,
): { readonly connection: ProviderConnection; readonly sent: Sent[] } {
  const sent: Sent[] = [];
  let next = 0;
  send?.(replies);
  const fetchFake = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    sent.push({
      url,
      method: init?.method,
      signal: init?.signal,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as Json) : {},
    });
    const reply = replies[Math.min(next, replies.length - 1)];
    next += 1;
    return Promise.resolve(
      typeof reply === "function" ? reply() : (reply ?? new Response("", { status: 500 })),
    );
  };
  return {
    sent,
    connection: {
      provider: "anthropic-test",
      baseUrl: "https://api.anthropic.test",
      apiKey: "sk-ant-test",
      fetch: fetchFake,
      send: fetchFake,
    },
  };
}

export interface ChatOptions {
  readonly reasoning?: Reasoning;
  readonly promptCaching?: PromptCaching;
  readonly maxTokens?: number;
  readonly price?: ModelPrice;
  readonly betas?: readonly string[];
  readonly version?: string;
}

/** The driver's chat model on `connection`, as its handler makes it. */
export function chatOn(
  connection: ProviderConnection,
  options: ChatOptions = {},
): AnthropicChatModel {
  return new AnthropicChatModel({
    settings: {
      model: MODEL,
      temperature: 0.2,
      maxTokens: options.maxTokens ?? 2000,
      ...(options.price === undefined ? {} : { price: options.price }),
    },
    reasoning: options.reasoning ?? Reasoning.off(),
    promptCaching: options.promptCaching ?? PromptCaching.off(),
    connection,
    anthropicVersion: options.version ?? "2023-06-01",
    betas: options.betas ?? [],
  });
}

/** Sonnet-like prices per million tokens: input 3, output 15, read 0.3, write 3.75, one-hour write 6. */
export const PRICE: ModelPrice = {
  inputPerMillion: usd(3),
  outputPerMillion: usd(15),
  cacheReadPerMillion: usd(0.3),
  cacheWritePerMillion: usd(3.75),
  cacheWrite1hPerMillion: usd(6),
};
