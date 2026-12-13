import { AIMessageChunk } from "../../langchain-adapter/messages.js";
import { ChatGenerationChunk } from "../../langchain-adapter/models.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { EventStreamError } from "../calls/event-stream-guard.js";
import type { PartialSpend } from "../transport/stream-partial.js";
import { errorOfObject } from "./anthropic-errors.js";
import { metadataOf } from "./anthropic-response.js";
import { callUsageOf, usageMetadataOf, type CallUsage } from "./anthropic-usage.js";
import { isRecord } from "./anthropic-types.js";

/**
 * A streamed message assembled from its events: text and thinking as they come, tool calls as the
 * pieces of their JSON, and — once, in the last chunk — the usage, the served model and why it stopped.
 * What the stream had used when it broke (#1399) is read from it: the input tokens `message_start` told,
 * the output counted from what came.
 */

const CHARS_PER_TOKEN = 4;

/** The field of each delta type that holds its piece. */
const DELTA_FIELDS: ReadonlyMap<unknown, string> = new Map([
  ["text_delta", "text"],
  ["thinking_delta", "thinking"],
  ["signature_delta", "signature"],
  ["input_json_delta", "partial_json"],
]);

const indexOf = (event: Readonly<Record<string, unknown>>): number =>
  typeof event.index === "number" ? event.index : 0;

const chunkOf = (
  fields: ConstructorParameters<typeof AIMessageChunk>[0],
  text = "",
): ChatGenerationChunk => new ChatGenerationChunk({ message: new AIMessageChunk(fields), text });

/** A usage object's fields that are set: a `null` in `message_delta` leaves what `message_start` said. */
const definedOf = (usage: unknown): Record<string, unknown> =>
  isRecord(usage)
    ? Object.fromEntries(Object.entries(usage).filter(([, value]) => value != null))
    : {};

export class MessageAssembly {
  readonly #provider: string;
  #message: Readonly<Record<string, unknown>> | undefined;
  #base: CallUsage | undefined;
  #deltaUsage: Record<string, unknown> = {};
  #stop: unknown;
  #chars = 0;
  #thinking = false;
  #done = false;

  constructor(provider: string) {
    this.#provider = provider;
  }

  /** Whether `message_stop` came. */
  get done(): boolean {
    return this.#done;
  }

  /** What the call had used so far, as far as the stream said: none before `message_start`. */
  get spent(): PartialSpend | undefined {
    if (this.#base === undefined) return undefined;
    const counted = Math.ceil(this.#chars / CHARS_PER_TOKEN);
    const { cacheWrite1hTokens, ...usage } = this.#base;
    return {
      usage: { ...usage, outputTokens: Math.max(usage.outputTokens, counted) },
      cacheWrite1hTokens,
    };
  }

  /** The chunk an event makes, when it makes one; a failed stream's `error` event throws. */
  handle(event: unknown): ChatGenerationChunk | undefined {
    if (!isRecord(event)) return undefined;
    switch (event.type) {
      case "message_start":
        this.#started(event.message);
        return undefined;
      case "content_block_start":
        return this.#blockStarted(event);
      case "content_block_delta":
        return this.#delta(event);
      case "message_delta":
        this.#ending(event);
        return undefined;
      case "message_stop":
        return this.#stopped();
      case "error":
        throw errorOfObject(event.error);
    }
    return undefined;
  }

  #started(message: unknown): void {
    if (!isRecord(message))
      throw new EventStreamError("the stream's message_start holds no message");
    this.#message = message;
    this.#base = callUsageOf(message.usage, this.#provider);
  }

  #blockStarted(event: Readonly<Record<string, unknown>>): ChatGenerationChunk | undefined {
    const block = event.content_block;
    const index = indexOf(event);
    if (!isRecord(block)) return undefined;
    if (block.type === "thinking") this.#thinking = true;
    if (block.type === "redacted_thinking" && typeof block.data === "string") {
      this.#thinking = true;
      return chunkOf({ content: [{ type: "redacted_thinking", data: block.data, index }] });
    }
    if (block.type !== "tool_use") return undefined;
    const call = {
      type: "tool_call_chunk" as const,
      id: String(block.id),
      name: String(block.name),
      args: "",
      index,
    };
    return chunkOf({ content: "", tool_call_chunks: [call] });
  }

  #delta(event: Readonly<Record<string, unknown>>): ChatGenerationChunk | undefined {
    const { delta } = event;
    if (!isRecord(delta)) return undefined;
    // an unknown type has no field: `undefined` names none, and the piece is none
    const value = delta[String(DELTA_FIELDS.get(delta.type))];
    if (typeof value !== "string") return undefined;
    return this.#deltaChunk(String(delta.type), value, indexOf(event));
  }

  #deltaChunk(type: string, value: string, index: number): ChatGenerationChunk | undefined {
    switch (type) {
      case "text_delta":
        return this.#text(value, index);
      case "thinking_delta":
        this.#chars += value.length;
        return chunkOf({ content: [{ type: "thinking", thinking: value, index }] });
      case "signature_delta":
        return chunkOf({ content: [{ type: "thinking", signature: value, index }] });
      default: {
        this.#chars += value.length;
        const call = { type: "tool_call_chunk" as const, args: value, index };
        return chunkOf({ content: "", tool_call_chunks: [call] });
      }
    }
  }

  #text(text: string, index: number): ChatGenerationChunk {
    this.#chars += text.length;
    // after thinking the answer is blocks too: a string would join the thinking blocks one by one
    return chunkOf({ content: this.#thinking ? [{ type: "text", text, index }] : text }, text);
  }

  #ending(event: Readonly<Record<string, unknown>>): void {
    if (isRecord(event.delta)) this.#stop = event.delta.stop_reason;
    this.#deltaUsage = { ...this.#deltaUsage, ...definedOf(event.usage) };
  }

  #stopped(): ChatGenerationChunk {
    const message = this.#message;
    if (message === undefined)
      throw new EventStreamError("the stream ended without a message_start");
    if (typeof message.model !== "string" || message.model === "")
      throw new ConfigError.ModelProvider({
        message: `${this.#provider}: the stream's message names no model`,
      });
    this.#done = true;
    const usage = callUsageOf(
      { ...(message.usage as object), ...this.#deltaUsage },
      this.#provider,
    );
    return chunkOf({
      content: "",
      usage_metadata: usageMetadataOf(usage),
      response_metadata: metadataOf({
        id: message.id,
        model: message.model,
        stop: this.#stop,
        hourWrites: usage.cacheWrite1hTokens,
      }),
    });
  }
}
