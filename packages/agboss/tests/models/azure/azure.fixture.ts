import { AzureChatModel } from "../../../src/models/azure/azure-chat-model.js";
import type { AIMessageChunk } from "../../../src/langchain-adapter/messages.js";
import type { ChatGenerationChunk } from "../../../src/langchain-adapter/models.js";
import { AzureTransport } from "../../../src/models/azure/azure-transport.js";
import { AZURE_API_VERSION } from "../../../src/models/azure/azure-url.js";
import type { AzureEndpointMode } from "../../../src/models/azure/azure-capabilities.js";
import type { EntraTokenSource } from "../../../src/cloud/azure-entra-auth.js";
import type { ProviderConnection } from "../../../src/models/handler.js";
import { PromptCaching, Reasoning } from "../../../src/models/index.js";
import type { ModelPrice } from "../../../src/models/cost.js";
import { usd } from "../../../src/units/index.js";

/** Test doubles of Azure OpenAI's API: its completions, its server-sent events, a connection that records what it was sent. Synthetic: no recorded secret, no real call. */

export const ENDPOINT = "https://res.openai.azure.com";
export const MODEL = "gpt-4.1";
export const SERVED = "gpt-4.1-2025-04-14";

export interface Json {
  [key: string]: Json;
}

/** A request body read as JSON: none, or a form (a token exchange), is an empty object. */
const jsonOf = (body: unknown): Json => {
  if (typeof body !== "string") return {};
  try {
    return JSON.parse(body) as Json;
  } catch {
    return {};
  }
};

export interface Sent {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Json;
  /** How the request treats a redirect (`"error"`: it follows none). */
  readonly redirect: RequestInit["redirect"];
}

export const usageOf = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  prompt_tokens: 10,
  completion_tokens: 5,
  total_tokens: 15,
  prompt_tokens_details: { cached_tokens: 0 },
  completion_tokens_details: { reasoning_tokens: 0 },
  ...fields,
});

/** A whole completion as the API answers a call that is not streamed. */
export const completion = (
  message: Record<string, unknown>,
  fields: Record<string, unknown> = {},
  finish = "stop",
): Response =>
  Response.json({
    id: "chatcmpl-1",
    object: "chat.completion",
    model: SERVED,
    choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", ...message } }],
    usage: usageOf(),
    prompt_filter_results: [{ prompt_index: 0, content_filter_results: {} }],
    ...fields,
  });

export const apiError = (
  status: number,
  code: string,
  headers: Record<string, string> = {},
): Response => Response.json({ error: { code, message: `${code}!` } }, { status, headers });

const chunk = (fields: Record<string, unknown>): object => ({
  id: "chatcmpl-1",
  object: "chat.completion.chunk",
  model: SERVED,
  ...fields,
});

/** What Azure sends first: the prompt's content-filter annotation, no choice at all. */
export const FILTER_CHUNK = chunk({ choices: [], prompt_filter_results: [{ prompt_index: 0 }] });

export const delta = (content: string): object =>
  chunk({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });

export const toolDelta = (index: number, fields: Record<string, unknown>): object =>
  chunk({
    choices: [{ index: 0, delta: { tool_calls: [{ index, ...fields }] }, finish_reason: null }],
  });

export const finish = (reason = "stop"): object =>
  chunk({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });

export const usageChunk = (usage: Record<string, unknown> = usageOf()): object =>
  chunk({ choices: [], usage });

/** A stream of events as the API sends them. */
export const stream = (events: readonly (object | string)[]): Response =>
  new Response(
    [...events, "[DONE]"]
      .map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
      .join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

/** A connection whose `fetch` answers `replies` in order (the last repeats) and records every request. */
export function fakeConnection(
  replies: readonly (Response | (() => Response))[],
  extra: Partial<ProviderConnection> = {},
): { readonly connection: ProviderConnection; readonly sent: Sent[] } {
  const sent: Sent[] = [];
  let next = 0;
  const fetchFake = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    sent.push({
      url,
      method: init?.method,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: jsonOf(init?.body),
      redirect: init?.redirect,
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
      provider: "azure-test",
      baseUrl: ENDPOINT,
      apiKey: "azure-test-key",
      fetch: fetchFake,
      send: fetchFake,
      ...extra,
    },
  };
}

export interface ChatOptions {
  readonly model?: string;
  readonly deployment?: string;
  readonly mode?: AzureEndpointMode;
  readonly apiVersion?: string;
  readonly reasoning?: Reasoning;
  readonly promptCaching?: PromptCaching;
  readonly maxTokens?: number;
  readonly entra?: EntraTokenSource;
  readonly apiKey?: string | undefined;
}

/** The transport of a chat model: the key (or the Entra source) the options give, else the connection's. */
function transportOf(connection: ProviderConnection, options: ChatOptions): AzureTransport {
  return new AzureTransport({
    fetch: connection.fetch,
    apiKey: options.entra === undefined ? (options.apiKey ?? connection.apiKey) : undefined,
    entra: options.entra,
  });
}

/** The driver's chat model on `connection`, as its handler makes it. */
export function chatOn(connection: ProviderConnection, options: ChatOptions = {}): AzureChatModel {
  const model = options.model ?? MODEL;
  return new AzureChatModel({
    settings: { model, temperature: 0.2, maxTokens: options.maxTokens ?? 2000 },
    reasoning: options.reasoning ?? Reasoning.off(),
    promptCaching: options.promptCaching ?? PromptCaching.off(),
    connection,
    transport: transportOf(connection, options),
    route: {
      mode: options.mode ?? "deployments",
      apiVersion: options.apiVersion ?? AZURE_API_VERSION,
      endpoint: ENDPOINT,
      deployment: options.deployment ?? model,
    },
  });
}

/** Prices per million tokens: input 2, output 8, cache read 0.5. */
export const PRICE: ModelPrice = {
  inputPerMillion: usd(2),
  outputPerMillion: usd(8),
  cacheReadPerMillion: usd(0.5),
};

/** Everything an async stream yields. */
export async function drain<T>(source: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of source) items.push(item);
  return items;
}

/** The AI message chunk a stream's chunk holds. */
export const aiOf = (chunk: ChatGenerationChunk | undefined): AIMessageChunk | undefined =>
  chunk?.message as AIMessageChunk | undefined;
