import { failureOfStatus } from "../model-failure.js";
import type { StreamSignal } from "../calls/event-stream.js";
import { statusOfErrorType } from "./anthropic-errors.js";
import { isRecord } from "./anthropic-types.js";

/**
 * What an Anthropic stream's events say, for the stream guard (`EventScanner`): the events the API
 * defines — `message_start`, `content_block_*`, `message_delta`, `message_stop`, `ping`, `error` — are
 * read here; an event of another shape (OpenAI's `choices`) is not, and `undefined` leaves it to its
 * own reader. A stream is complete only at `message_stop`; an `error` event inside an HTTP 200 is a
 * failed call (`overloaded_error` / `api_error`: the server's, `rate_limit_error`: a 429, the client's
 * own errors: no provider failure).
 */

const EVENTS: ReadonlySet<unknown> = new Set([
  "message_start",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
  "message_delta",
  "message_stop",
  "ping",
  "error",
]);

const CONTENT: StreamSignal = { kind: "content" };
const END: StreamSignal = { kind: "end" };

const hasText = (value: unknown): boolean => typeof value === "string" && value !== "";

/** The delta fields that carry what the user is shown or the call's own state. */
const DELTA_FIELDS = ["text", "thinking", "partial_json", "signature"] as const;

function carriesContent(event: Readonly<Record<string, unknown>>): boolean {
  if (event.type === "content_block_start") {
    const block = event.content_block;
    return isRecord(block) && (block.type === "tool_use" || block.type === "redacted_thinking");
  }
  const { delta } = event;
  return (
    event.type === "content_block_delta" &&
    isRecord(delta) &&
    DELTA_FIELDS.some((field) => hasText(delta[field]))
  );
}

function errorSignalOf(event: Readonly<Record<string, unknown>>): StreamSignal {
  const { error } = event;
  const detail = isRecord(error) ? error : {};
  const message = typeof detail.message === "string" ? detail.message : "the stream failed";
  return { kind: "error", message, failure: failureOfStatus(statusOfErrorType(detail.type)) };
}

/** The signals of one parsed event when it is an Anthropic event; `undefined` when it is not. */
export function anthropicSignalsOf(
  event: Readonly<Record<string, unknown>>,
): StreamSignal[] | undefined {
  const { type } = event;
  if (!EVENTS.has(type)) return undefined;
  if (type === "error") return [errorSignalOf(event)];
  if (type === "message_stop") return [END];
  return carriesContent(event) ? [CONTENT] : [];
}
