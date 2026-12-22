import { EventReader } from "../event-stream-lines.js";
import { failureOfStatus, ModelFailure, statusOfErrorType } from "../model-failure.js";

/**
 * What a provider's server-sent events say (#1005): OpenAI-compatible `data: {…}` lines. A stream
 * is complete only when it said so (`[DONE]` or a `finish_reason`); an `{error}` inside an HTTP 200
 * is a failed call, never a success. Gemini's events (#1518) are read too:
 * a candidate's `finishReason` ends them. The readers of JSON that the Gemini driver shares live here, in a module the
 * root import loads anyway: the driver itself loads on its first call.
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

/** A JSON object: not null, not an array. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What `parsedJson` gives for a text that is no JSON: JSON has no value of its own, so it is none a text can parse to. */
export const NOT_JSON: unique symbol = Symbol("not json");

/** The JSON of a text, or `NOT_JSON` for a text that is none (a keep-alive, a body that is no JSON). */
export function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return NOT_JSON;
  }
}

const CLIENT_ERROR =
  /invalid|unauthori|forbidden|not.?found|context.?length|bad.?request|permission/i;

/**
 * The failure an error object inside a 200 means: its `code` as an HTTP status (429 → rate limit),
 * or a code's name; a client error (400, 401, an invalid request) is no provider failure; any other
 * error is a server's.
 */
export function failureOfErrorObject(error: Record<string, unknown>): ModelFailure | undefined {
  const gemini = geminiFailureOf(error);
  if (gemini !== null) return gemini;
  const { code } = error;
  if (typeof code === "number") return failureOfStatus(code) ?? undefined;
  // a code that is no text (none, an object) names no failure: its text matches none of the words below
  const name = String(code);
  if (/rate|too.?many|quota/i.test(name)) return ModelFailure.RateLimited;
  if (/timeout|timed.?out/i.test(name)) return ModelFailure.Timeout;
  return CLIENT_ERROR.test(name) ? undefined : ModelFailure.ServerError;
}

const CONTENT: StreamSignal = { kind: "content" };
const END: StreamSignal = { kind: "end" };

/** What a Gemini stream's events say (#1518): content is text, thinking or a function call; a `finishReason` or a refused prompt ends the answer (Gemini has no `[DONE]`). */
/** Whether a part is something the user is shown or the loop acts on: text, thinking, a function call. */
function partCarriesContent(part: unknown): boolean {
  if (!isRecord(part)) return false;
  return (typeof part.text === "string" && part.text !== "") || isRecord(part.functionCall);
}

/** Whether a candidate carries content. */
const candidateHasContent = (candidate: unknown): boolean => {
  const content = isRecord(candidate) ? candidate.content : undefined;
  const parts = isRecord(content) ? content.parts : undefined;
  return Array.isArray(parts) && parts.some(partCarriesContent);
};

/** Whether a candidate says why it ended. */
const candidateHasFinish = (candidate: unknown): boolean => {
  const reason = isRecord(candidate) ? candidate.finishReason : undefined;
  return typeof reason === "string" && reason !== "" && reason !== "FINISH_REASON_UNSPECIFIED";
};

/** Whether the prompt was refused: no candidate will follow. */
function isBlocked(event: Record<string, unknown>): boolean {
  const feedback = event.promptFeedback;
  const reason = isRecord(feedback) ? feedback.blockReason : undefined;
  return typeof reason === "string" && reason !== "";
}

/**
 * The signals of a Gemini event; `undefined` for an event that is no Gemini one (an OpenAI chunk), which
 * the other dialects read.
 */
export function geminiSignalsOf(event: Record<string, unknown>): StreamSignal[] | undefined {
  const { candidates } = event;
  const isGemini =
    Array.isArray(candidates) || isRecord(event.promptFeedback) || isRecord(event.usageMetadata);
  if (!isGemini) return undefined;
  // Stryker disable next-line ArrayDeclaration: equivalent: a text in the place of no candidates is no candidate: neither content nor a finish
  const list: unknown[] = Array.isArray(candidates) ? candidates : [];
  return [
    ...(list.some(candidateHasContent) ? [CONTENT] : []),
    ...(list.some(candidateHasFinish) || isBlocked(event) ? [END] : []),
  ];
}

/** Google's status words that are the provider's failure, with what each is. */
const FAILURE_OF_STATUS: Readonly<Record<string, ModelFailure>> = {
  RESOURCE_EXHAUSTED: ModelFailure.RateLimited,
  DEADLINE_EXCEEDED: ModelFailure.Timeout,
  UNAVAILABLE: ModelFailure.ServerError,
  INTERNAL: ModelFailure.ServerError,
  UNKNOWN: ModelFailure.ServerError,
};

/** Google's status words of a request that is wrong: no failure of the provider. */
const REQUEST_STATUSES: ReadonlySet<string> = new Set([
  "INVALID_ARGUMENT",
  "FAILED_PRECONDITION",
  "OUT_OF_RANGE",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "CANCELLED",
]);

/**
 * The failure of a Gemini `{ error: { code, status, message } }`: `RESOURCE_EXHAUSTED` is a rate limit,
 * `UNAVAILABLE` and `INTERNAL` a server's, `DEADLINE_EXCEEDED` a timeout, any request error none. `null`
 * for an error that names no Google status, which the other dialects read by its code.
 */
export function geminiFailureOf(error: Record<string, unknown>): ModelFailure | undefined | null {
  const status = String(error.status);
  if (Object.hasOwn(FAILURE_OF_STATUS, status)) return FAILURE_OF_STATUS[status];
  return REQUEST_STATUSES.has(status) ? undefined : null;
}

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
  // Anthropic's `type`d events first; Gemini's and OpenAI-compatible `choices` below
  return anthropicSignalsOf(event) ?? chunkSignalsOf(event);
}

/** The signals of a Gemini or OpenAI-compatible event. */
function chunkSignalsOf(event: Record<string, unknown>): StreamSignal[] {
  const { error, choices } = event;
  // Stryker disable next-line ArrayDeclaration: equivalent: a text in the place of no choices is no choice (no record): it finishes nothing and says nothing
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
  const gemini = geminiSignalsOf(event);
  if (gemini !== undefined) return gemini;
  const content = list.some((choice) => isRecord(choice) && carriesContent(choice.delta));
  return [...(content ? [CONTENT] : []), ...(finish ? [END] : [])];
}

/** The signals of one `data:` payload. */
function signalsOfData(payload: string): StreamSignal[] {
  // as the OpenAI client reads it: a payload that starts with it, never a trimmed one
  if (payload.startsWith("[DONE]")) return [END];
  // not JSON: a keep-alive or a server's own line, says nothing
  return signalsOfEvent(parsedJson(payload));
}

/** What the guard reads a body with: server-sent events (`EventScanner`), or another framing's (AWS's binary event stream, #1618). */
export interface SignalScanner {
  /** Whether the last `push` carried progress: what restarts the stall bound. */
  readonly progressed: boolean;
  push(bytes: Uint8Array): StreamSignal[];
  finish(): StreamSignal[];
}

/** Reads a stream's bytes as events: the signals of every complete event's payload (its `data:` lines joined, #1329), a partial one kept. */
export class EventScanner {
  readonly #events = new EventReader();
  readonly #decoder = new TextDecoder();
  /** Whether the line being read is a comment: `undefined` until its first character. */
  #isComment: boolean | undefined;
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
        this.#isComment ??= content.startsWith(":");
        if (!this.#isComment) progressed = true;
      }
      if (index < parts.length - 1) this.#isComment = undefined; // a newline ends the line
    });
    return progressed;
  }
}
