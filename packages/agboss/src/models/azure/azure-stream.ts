import { AIMessageChunk } from "../../langchain-adapter/messages.js";
import { ChatGenerationChunk } from "../../langchain-adapter/models.js";
import { isRecord } from "../calls/event-stream.js";
import { EventStreamError } from "../calls/event-stream-guard.js";
import type { PartialSpend } from "../transport/stream-partial.js";
import { errorOfObject } from "./azure-errors.js";
import { metadataOf } from "./azure-response.js";
import { callUsageOf, usageMetadataOf } from "./azure-usage.js";

/**
 * A streamed completion assembled from its chunks: text as it comes, tool calls as the pieces of their
 * arguments, and — once, in the last chunk — the usage (the `include_usage` chunk after the finish), the
 * model served and why it stopped. Azure's first chunk can carry no choice at all, only the prompt's
 * content-filter annotation (`prompt_filter_results`): it says nothing and is skipped. What the stream had
 * used when it broke (#1399) is the request's own input estimate and the output counted from what came.
 */

const CHARS_PER_TOKEN = 4;

const chunkOf = (
  fields: ConstructorParameters<typeof AIMessageChunk>[0],
  text = "",
): ChatGenerationChunk => new ChatGenerationChunk({ message: new AIMessageChunk(fields), text });

export class CompletionAssembly {
  readonly #provider: string;
  readonly #estimatedInput: number;
  #model: string | undefined;
  #id: unknown;
  #finish: unknown;
  #chars = 0;
  #seen = false;
  #done = false;

  constructor(provider: string, estimatedInput: number) {
    this.#provider = provider;
    this.#estimatedInput = estimatedInput;
  }

  /** Whether the usage chunk came: the stream is complete and accounted. */
  get done(): boolean {
    return this.#done;
  }

  /** What the call had used so far; none before any chunk. */
  get spent(): PartialSpend | undefined {
    if (!this.#seen) return undefined;
    return {
      usage: {
        inputTokens: this.#estimatedInput,
        outputTokens: Math.ceil(this.#chars / CHARS_PER_TOKEN),
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    };
  }

  /** The chunk an event makes, when it makes one; a failed stream's `error` event throws. */
  handle(event: unknown): ChatGenerationChunk | undefined {
    if (!isRecord(event)) return undefined;
    if (isRecord(event.error)) throw errorOfObject(event.error);
    this.#seen = true;
    if (typeof event.model === "string" && event.model !== "") this.#model = event.model;
    this.#id ??= event.id;
    const usage = event.usage;
    const choice = Array.isArray(event.choices) ? (event.choices as unknown[])[0] : undefined;
    const chunk = isRecord(choice) ? this.#choice(choice) : undefined;
    if (!isRecord(usage)) return chunk;
    const finished = this.#finished(usage);
    return chunk === undefined ? finished : chunk.concat(finished);
  }

  #choice(choice: Readonly<Record<string, unknown>>): ChatGenerationChunk | undefined {
    if (typeof choice.finish_reason === "string") this.#finish = choice.finish_reason;
    const delta = choice.delta;
    if (!isRecord(delta)) return undefined;
    const calls = Array.isArray(delta.tool_calls) ? (delta.tool_calls as unknown[]) : [];
    const text = typeof delta.content === "string" ? delta.content : "";
    if (text === "" && calls.length === 0) return undefined;
    this.#chars += text.length;
    const chunks = calls.flatMap((call) => this.#callChunk(call));
    return chunkOf({ content: text, tool_call_chunks: chunks }, text);
  }

  #callChunk(call: unknown) {
    if (!isRecord(call)) return [];
    const fn = isRecord(call.function) ? call.function : {};
    const args = typeof fn.arguments === "string" ? fn.arguments : "";
    this.#chars += args.length;
    return [
      {
        type: "tool_call_chunk" as const,
        index: typeof call.index === "number" ? call.index : 0,
        ...(typeof call.id === "string" ? { id: call.id } : {}),
        ...(typeof fn.name === "string" ? { name: fn.name } : {}),
        args,
      },
    ];
  }

  #finished(usage: Readonly<Record<string, unknown>>): ChatGenerationChunk {
    if (this.#model === undefined) throw new EventStreamError("the stream names no model");
    this.#done = true;
    return chunkOf({
      content: "",
      usage_metadata: usageMetadataOf(callUsageOf(usage, this.#provider)),
      response_metadata: metadataOf({ id: this.#id, model: this.#model, finish: this.#finish }),
    });
  }
}
