import { EventReader } from "../event-stream-lines.js";
import { failureOfStatus, ModelFailure, statusOfErrorType } from "../model-failure.js";

/**
 * What a provider's server-sent events say (#1005): OpenAI-compatible `data: {…}` lines. A stream
 * is complete only when it said so (`[DONE]` or a `finish_reason`); an `{error}` inside an HTTP 200
 * is a failed call, never a success.
 */

/** One signal of the stream, in order. */
export type StreamSignal =
  | { readonly kind: "content" }
  | { readonly kind: "end" }
  | {
      readonly kind: "error";
      readonly message: string;
      readonly failure: ModelFailure | undefined;
    };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const CLIENT_ERROR =
  /invalid|unauthori|forbidden|not.?found|context.?length|bad.?request|permission/i;

/**
 * The failure an error object inside a 200 means: its `code` as an HTTP status (429 → rate limit),
 * or a code's name; a client error (400, 401, an invalid request) is no provider failure; any other
 * error is a server's.
 */
export function failureOfErrorObject(error: Record<string, unknown>): ModelFailure | undefined {
  const { code } = error;
  if (typeof code === "number") return failureOfStatus(code) ?? undefined;
  const name = typeof code === "string" ? code : "";
  if (/rate|too.?many|quota/i.test(name)) return ModelFailure.RateLimited;
  if (/timeout|timed.?out/i.test(name)) return ModelFailure.Timeout;
  return CLIENT_ERROR.test(name) ? undefined : ModelFailure.ServerError;
}

const CONTENT: StreamSignal = { kind: "content" };
const END: StreamSignal = { kind: "end" };

const hasText = (value: unknown): boolean => typeof value === "string" && value !== "";

/** Whether a choice's delta carries something the user is shown: text, a tool call, reasoning. */
function carriesContent(delta: unknown): boolean {
  if (!isRecord(delta)) return false;
  const { content, reasoning, reasoning_content: reasoningContent, tool_calls: calls } = delta;
  return (
    hasText(content) ||
    hasText(reasoning) ||
    hasText(reasoningContent) ||
    (Array.isArray(calls) && calls.length > 0) ||
    delta.function_call !== undefined
  );
}

/**
 * What an Anthropic stream's events say (#1517): the events the API defines — `message_start`,
 * `content_block_*`, `message_delta`, `message_stop`, `ping`, `error` — are read here; an event of another
 * shape (OpenAI's `choices`) is not, and `undefined` leaves it to its own reader. A stream is complete only
 * at `message_stop`; an `error` event inside an HTTP 200 is a failed call (`overloaded_error` / `api_error`:
 * the server's, `rate_limit_error`: a 429, the client's own errors: no provider failure).
 */
const ANTHROPIC_EVENTS: ReadonlySet<unknown> = new Set([
  "message_start",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
  "message_delta",
  "message_stop",
  "ping",
  "error",
]);

/** The delta fields that carry what the user is shown or the call's own state. */
const ANTHROPIC_DELTA_FIELDS = ["text", "thinking", "partial_json", "signature"] as const;

function anthropicCarriesContent(event: Record<string, unknown>): boolean {
  if (event.type === "content_block_start") {
    const block = event.content_block;
    return isRecord(block) && (block.type === "tool_use" || block.type === "redacted_thinking");
  }
  const { delta } = event;
  return (
    event.type === "content_block_delta" &&
    isRecord(delta) &&
    ANTHROPIC_DELTA_FIELDS.some((field) => hasText(delta[field]))
  );
}

function anthropicErrorOf(event: Record<string, unknown>): StreamSignal {
  const detail = isRecord(event.error) ? event.error : {};
  const message = typeof detail.message === "string" ? detail.message : "the stream failed";
  return { kind: "error", message, failure: failureOfStatus(statusOfErrorType(detail.type)) };
}

/** The signals of an Anthropic event; `undefined` for an event that is not one. */
export function anthropicSignalsOf(event: Record<string, unknown>): StreamSignal[] | undefined {
  const { type } = event;
  if (!ANTHROPIC_EVENTS.has(type)) return undefined;
  if (type === "error") return [anthropicErrorOf(event)];
  if (type === "message_stop") return [END];
  return anthropicCarriesContent(event) ? [CONTENT] : [];
}

/** The signals of one parsed event, in order; none for one that says nothing (a role, a usage chunk). */
function signalsOfEvent(event: unknown): StreamSignal[] {
  if (!isRecord(event)) return [];
  // a dialect's own events first (Anthropic's `type`d ones); OpenAI-compatible `choices` below
  const anthropic = anthropicSignalsOf(event);
  if (anthropic !== undefined) return anthropic;
  const { error, choices } = event;
  const list: unknown[] = Array.isArray(choices) ? choices : [];
  const finish = list.some(
    (choice) => isRecord(choice) && typeof choice.finish_reason === "string",
  );
  const failed = list.some((choice) => isRecord(choice) && choice.finish_reason === "error");
  if (isRecord(error) || failed) {
    const detail = isRecord(error) ? error : {};
    const message = typeof detail.message === "string" ? detail.message : "the stream failed";
    return [{ kind: "error", message, failure: failureOfErrorObject(detail) }];
  }
  const content = list.some((choice) => isRecord(choice) && carriesContent(choice.delta));
  return [...(content ? [CONTENT] : []), ...(finish ? [END] : [])];
}

/** The signals of one `data:` payload. */
function signalsOfData(payload: string): StreamSignal[] {
  // as the OpenAI client reads it: a payload that starts with it, never a trimmed one
  if (payload.startsWith("[DONE]")) return [END];
  try {
    return signalsOfEvent(JSON.parse(payload));
  } catch {
    return []; // not JSON: a keep-alive or a server's own line, says nothing
  }
}

/** Reads a stream's bytes as events: the signals of every complete event's payload (its `data:` lines joined, #1329), a partial one kept. */
export class EventScanner {
  readonly #events = new EventReader();
  readonly #decoder = new TextDecoder();
  /** The kind of the line being read: `undefined` until its first character. */
  #line: "comment" | "field" | undefined;
  #progressed = false;

  /**
   * Whether the last `push` carried more than the stream's own upkeep (#1125): any byte of a line
   * that is no `:` comment (a data line, even a partial one, a field) is progress; comments and
   * blank lines — what a proxy or a hung provider sends to keep a connection open — are not.
   */
  get progressed(): boolean {
    return this.#progressed;
  }

  /** The signals of what `bytes` completed. */
  push(bytes: Uint8Array): StreamSignal[] {
    const text = this.#decoder.decode(bytes, { stream: true });
    this.#progressed = this.#progressOf(text);
    return this.#events
      .push(text)
      .flatMap((event) => (event.data === undefined ? [] : signalsOfData(event.data)));
  }

  /**
   * The signals of the last event when the body ends without its blank line — whole, as every event
   * is read: a servers' last event may end with one line end (the clients read it, #1329).
   */
  finish(): StreamSignal[] {
    const event = this.#events.finish();
    return event?.data === undefined ? [] : signalsOfData(event.data);
  }

  #progressOf(text: string): boolean {
    let progressed = false;
    const parts = text.split("\n");
    parts.forEach((part, index) => {
      const content = part.replace(/\r$/, "");
      if (content !== "") {
        this.#line ??= content.startsWith(":") ? "comment" : "field";
        if (this.#line === "field") progressed = true;
      }
      if (index < parts.length - 1) this.#line = undefined; // a newline ends the line
    });
    return progressed;
  }
}
