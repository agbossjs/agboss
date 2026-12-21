import { AwsCredentialSource } from "../../../src/cloud/aws-credentials.js";
import type { AIMessageChunk } from "../../../src/langchain-adapter/messages.js";
import type { ChatGenerationChunk } from "../../../src/langchain-adapter/models.js";
import { BedrockChatModel } from "../../../src/models/bedrock/bedrock-chat-model.js";
import { BedrockTransport } from "../../../src/models/bedrock/bedrock-transport.js";
import type { ProviderConnection } from "../../../src/models/handler.js";
import { PromptCaching, Reasoning } from "../../../src/models/index.js";
import type { ModelPrice } from "../../../src/models/cost.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { usd } from "../../../src/units/index.js";
import { encodeAwsFrame } from "../../cloud/aws-event-stream-encoder.js";

/** Test doubles of Bedrock's runtime API: its answers, its binary streams, a connection that records what it was sent. Synthetic: no recorded secret, no real call. */

export const REGION = "us-east-1";
export const BASE_URL = "https://bedrock-runtime.us-east-1.amazonaws.com";
export const MODEL = "us.anthropic.claude-sonnet-4-20250514-v1:0";
export const KEYS = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
  sessionToken: "SESSION-TOKEN-EXAMPLE",
};

/** A request body read as the nested JSON it is: any key is one more level. */
export interface Json {
  [key: string]: Json;
}

/** A request the fake API got. */
export interface Sent {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Json;
  readonly bodyText: string;
  /** How the request treats a redirect (`"error"`: it follows none). */
  readonly redirect: RequestInit["redirect"];
}

export const usageOf = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  inputTokens: 10,
  outputTokens: 5,
  totalTokens: 15,
  ...fields,
});

/** A whole answer as `converse` makes it. */
export const converse = (
  content: readonly object[],
  fields: Record<string, unknown> = {},
): Response =>
  Response.json({
    output: { message: { role: "assistant", content } },
    stopReason: "end_turn",
    usage: usageOf(),
    metrics: { latencyMs: 12 },
    ...fields,
  });

export const apiError = (
  status: number,
  type: string,
  headers: Record<string, string> = {},
): Response =>
  Response.json(
    { message: `${type}!` },
    {
      status,
      headers: { "x-amzn-errortype": `${type}:http://internal.amazon.com/coral/`, ...headers },
    },
  );

/** One frame of a stream: `messageStart`, `contentBlockDelta`, … */
export const frame = (type: string, payload: unknown): Uint8Array =>
  encodeAwsFrame({ eventType: type, payload: JSON.stringify(payload) });

export const exceptionFrame = (type: string, message = "no"): Uint8Array =>
  encodeAwsFrame({
    messageType: "exception",
    exceptionType: type,
    payload: JSON.stringify({ message }),
  });

export const textFrames = (...pieces: string[]): Uint8Array[] => [
  frame("contentBlockStart", { contentBlockIndex: 0, start: {} }),
  ...pieces.map((text) => frame("contentBlockDelta", { contentBlockIndex: 0, delta: { text } })),
  frame("contentBlockStop", { contentBlockIndex: 0 }),
];

export const toolFrames = (
  index: number,
  id: string,
  name: string,
  ...json: string[]
): Uint8Array[] => [
  frame("contentBlockStart", {
    contentBlockIndex: index,
    start: { toolUse: { toolUseId: id, name } },
  }),
  ...json.map((input) =>
    frame("contentBlockDelta", { contentBlockIndex: index, delta: { toolUse: { input } } }),
  ),
  frame("contentBlockStop", { contentBlockIndex: index }),
];

export const thinkingFrames = (index: number, text: string, signature: string): Uint8Array[] => [
  frame("contentBlockDelta", {
    contentBlockIndex: index,
    delta: { reasoningContent: { text } },
  }),
  frame("contentBlockDelta", {
    contentBlockIndex: index,
    delta: { reasoningContent: { signature } },
  }),
  frame("contentBlockStop", { contentBlockIndex: index }),
];

export const START = (): Uint8Array => frame("messageStart", { role: "assistant" });
export const END = (
  stop = "end_turn",
  usage: Record<string, unknown> = usageOf(),
): Uint8Array[] => [
  frame("messageStop", { stopReason: stop }),
  frame("metadata", { usage, metrics: { latencyMs: 20 } }),
];

/** The bytes of frames joined. */
export const joined = (frames: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(frames.reduce((sum, one) => sum + one.byteLength, 0));
  let at = 0;
  for (const one of frames) {
    out.set(one, at);
    at += one.byteLength;
  }
  return out;
};

/** A stream answer whose body arrives in chunks of `size` bytes (default: one chunk per frame). */
export function eventStream(frames: readonly Uint8Array[], size?: number): Response {
  const chunks =
    size === undefined
      ? [...frames]
      : Array.from({ length: Math.ceil(joined(frames).byteLength / size) }, (_, index) =>
          joined(frames).slice(index * size, (index + 1) * size),
        );
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } },
  );
}

/** What a request sent, as the tests read it. */
function sentOf(input: Parameters<typeof fetch>[0], init: RequestInit | undefined): Sent {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const bodyText = typeof init?.body === "string" ? init.body : "";
  return {
    url,
    method: init?.method,
    headers: Object.fromEntries(new Headers(init?.headers).entries()),
    body: bodyText === "" ? {} : (JSON.parse(bodyText) as Json),
    bodyText,
    redirect: init?.redirect,
  };
}

/** A connection whose `fetch` answers `replies` in order (the last repeats) and records every request. */
export function fakeConnection(
  replies: readonly (Response | (() => Response))[],
  options: { readonly parameters?: Record<string, string> } = {},
): { readonly connection: ProviderConnection; readonly sent: Sent[] } {
  const sent: Sent[] = [];
  let next = 0;
  const fetchFake = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    sent.push(sentOf(input, init));
    const reply = replies[Math.min(next, replies.length - 1)];
    next += 1;
    return Promise.resolve(
      typeof reply === "function" ? reply() : (reply ?? new Response("", { status: 500 })),
    );
  };
  return {
    sent,
    connection: {
      provider: "bedrock-test",
      baseUrl: BASE_URL,
      apiKey: undefined,
      parameters: options.parameters ?? { region: REGION },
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
  readonly model?: string;
  readonly clock?: VirtualClock;
  readonly guardrail?: { guardrailIdentifier: string; guardrailVersion: string };
}

/** The transport of `connection` on static keys, signing at the clock's time. */
export function transportOn(
  connection: ProviderConnection,
  clock: VirtualClock = new VirtualClock(),
): BedrockTransport {
  return new BedrockTransport({
    baseUrl: connection.baseUrl,
    region: REGION,
    fetch: connection.fetch,
    headers: connection.headers,
    source: new AwsCredentialSource({
      auth: { kind: "credentials", keys: KEYS },
      region: REGION,
      environment: {},
      fetch: connection.fetch,
      clock,
    }),
    clock,
  });
}

/** The driver's chat model on `connection`, as its handler makes it. */
export function chatOn(
  connection: ProviderConnection,
  options: ChatOptions = {},
): BedrockChatModel {
  return new BedrockChatModel({
    settings: {
      model: options.model ?? MODEL,
      temperature: 0.2,
      maxTokens: options.maxTokens ?? 2000,
      ...(options.price === undefined ? {} : { price: options.price }),
    },
    reasoning: options.reasoning ?? Reasoning.off(),
    promptCaching: options.promptCaching ?? PromptCaching.off(),
    connection,
    transport: transportOn(connection, options.clock),
    ...(options.guardrail === undefined ? {} : { guardrail: options.guardrail }),
  });
}

/** Sonnet-like prices per million tokens: input 3, output 15, read 0.3, write 3.75. */
export const PRICE: ModelPrice = {
  inputPerMillion: usd(3),
  outputPerMillion: usd(15),
  cacheReadPerMillion: usd(0.3),
  cacheWritePerMillion: usd(3.75),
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
