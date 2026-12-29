import { AIMessageChunk } from "../../langchain-adapter/messages.js";
import { ChatGenerationChunk } from "../../langchain-adapter/models.js";
import { EventStreamError } from "../calls/event-stream-guard.js";
import type { PartialSpend } from "../transport/stream-partial.js";
import type { ConverseEvent } from "./bedrock-frames.js";
import { metadataOf } from "./bedrock-response.js";
import { callUsageOf, usageMetadataOf } from "./bedrock-usage.js";
import { isRecord } from "./bedrock-types.js";

/**
 * A streamed message assembled from its events: text and reasoning as they come, tool calls as the pieces
 * of their JSON, and — once, in the last chunk — the usage (`metadata`) and why it stopped (`messageStop`).
 * What the stream had used when it broke (#1399): Converse reports usage only at the end, so the input is the
 * request's own estimate and the output is counted from what came.
 */

const CHARS_PER_TOKEN = 4;

const chunkOf = (
  fields: ConstructorParameters<typeof AIMessageChunk>[0],
  text = "",
): ChatGenerationChunk => new ChatGenerationChunk({ message: new AIMessageChunk(fields), text });

const indexOf = (payload: Readonly<Record<string, unknown>>): number =>
  typeof payload.contentBlockIndex === "number" ? payload.contentBlockIndex : 0;

export class MessageAssembly {
  readonly #provider: string;
  readonly #model: string;
  readonly #estimatedInput: number;
  #started = false;
  #stop: unknown;
  #chars = 0;
  #thinking = false;
  #done = false;

  constructor(provider: string, model: string, estimatedInput: number) {
    this.#provider = provider;
    this.#model = model;
    this.#estimatedInput = estimatedInput;
  }

  /** Whether `metadata` came: the stream is complete. */
  get done(): boolean {
    return this.#done;
  }

  /** What the call had used so far: none before the message started. */
  get spent(): PartialSpend | undefined {
    if (!this.#started) return undefined;
    return {
      usage: {
        inputTokens: this.#estimatedInput,
        outputTokens: Math.ceil(this.#chars / CHARS_PER_TOKEN),
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    };
  }

  /** The chunk an event makes, when it makes one. */
  handle(event: ConverseEvent): ChatGenerationChunk | undefined {
    const { payload } = event;
    if (!isRecord(payload)) return undefined;
    switch (event.type) {
      case "messageStart":
        this.#started = true;
        return undefined;
      case "contentBlockStart":
        return this.#blockStarted(payload);
      case "contentBlockDelta":
        return this.#delta(payload);
      case "messageStop":
        this.#stop = payload.stopReason;
        return undefined;
      case "metadata":
        return this.#finished(payload);
    }
    return undefined;
  }

  #blockStarted(payload: Readonly<Record<string, unknown>>): ChatGenerationChunk | undefined {
    const start = payload.start;
    const use = isRecord(start) ? start.toolUse : undefined;
    if (!isRecord(use)) return undefined;
    const call = {
      type: "tool_call_chunk" as const,
      id: String(use.toolUseId),
      name: String(use.name),
      args: "",
      index: indexOf(payload),
    };
    return chunkOf({ content: "", tool_call_chunks: [call] });
  }

  #delta(payload: Readonly<Record<string, unknown>>): ChatGenerationChunk | undefined {
    const { delta } = payload;
    if (!isRecord(delta)) return undefined;
    const index = indexOf(payload);
    if (typeof delta.text === "string") return this.#text(delta.text, index);
    if (isRecord(delta.toolUse) && typeof delta.toolUse.input === "string")
      return this.#toolInput(delta.toolUse.input, index);
    return isRecord(delta.reasoningContent)
      ? this.#reasoning(delta.reasoningContent, index)
      : undefined;
  }

  #text(text: string, index: number): ChatGenerationChunk {
    this.#chars += text.length;
    // after thinking the answer is blocks too: a string would join the thinking blocks one by one
    return chunkOf({ content: this.#thinking ? [{ type: "text", text, index }] : text }, text);
  }

  #toolInput(partial: string, index: number): ChatGenerationChunk {
    this.#chars += partial.length;
    return chunkOf({
      content: "",
      tool_call_chunks: [{ type: "tool_call_chunk" as const, args: partial, index }],
    });
  }

  #reasoning(
    reasoning: Readonly<Record<string, unknown>>,
    index: number,
  ): ChatGenerationChunk | undefined {
    if (typeof reasoning.text === "string") {
      this.#thinking = true;
      this.#chars += reasoning.text.length;
      return chunkOf({ content: [{ type: "thinking", thinking: reasoning.text, index }] });
    }
    if (typeof reasoning.signature === "string")
      return chunkOf({ content: [{ type: "thinking", signature: reasoning.signature, index }] });
    if (typeof reasoning.redactedContent === "string") {
      this.#thinking = true;
      return chunkOf({
        content: [{ type: "redacted_thinking", data: reasoning.redactedContent, index }],
      });
    }
    return undefined;
  }

  #finished(payload: Readonly<Record<string, unknown>>): ChatGenerationChunk {
    if (!this.#started)
      throw new EventStreamError("the stream's metadata came before a message started");
    this.#done = true;
    const usage = callUsageOf(payload.usage, this.#provider);
    return chunkOf({
      content: "",
      usage_metadata: usageMetadataOf(usage),
      response_metadata: metadataOf({
        model: this.#model,
        stop: this.#stop,
        hourWrites: usage.cacheWrite1hTokens,
      }),
    });
  }
}
