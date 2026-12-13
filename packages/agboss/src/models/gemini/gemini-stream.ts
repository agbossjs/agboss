import { EventReader, type ParsedEvent } from "../event-stream-lines.js";
import { GeminiApiError } from "./gemini-api.js";
import { responseOf, type GeminiResponse } from "./gemini-response.js";
import { isRecord, NOT_JSON, parsedJson } from "../calls/event-stream.js";

/** An HTTP status for an error event with no numeric `code`: Google's status words, as the API would answer them. */
const STATUS_OF_WORD: ReadonlyMap<string, number> = new Map([
  ["INVALID_ARGUMENT", 400],
  ["UNAUTHENTICATED", 401],
  ["PERMISSION_DENIED", 403],
  ["NOT_FOUND", 404],
  ["RESOURCE_EXHAUSTED", 429],
  ["UNAVAILABLE", 503],
  ["DEADLINE_EXCEEDED", 504],
]);

/** The failure an `{ error }` event says, as the error of the call. */
function errorOfEvent(error: Record<string, unknown>): GeminiApiError {
  const { code, status, message } = error;
  const named = STATUS_OF_WORD.get(String(status));
  const http = Number.isInteger(code) ? Number(code) : (named ?? 500);
  const text = typeof message === "string" ? message.slice(0, 400) : "the stream failed";
  return new GeminiApiError(http, text, http === 401 ? "invalid_api_key" : undefined);
}

/** The events the body's end completes: what the decoder held back, and the last event when it has no blank line. */
function endOf(
  events: EventReader,
  decoder: InstanceType<typeof TextDecoder>,
): readonly ParsedEvent[] {
  const completed = events.push(decoder.decode());
  const last = events.finish();
  return last === undefined ? completed : [...completed, last];
}

/** The responses of events: an `{ error }` is the call's failure, an event that is no JSON says nothing. */
function* responsesOf(events: readonly ParsedEvent[]): Generator<GeminiResponse> {
  for (const event of events) {
    // Stryker disable next-line StringLiteral: equivalent: an event with no data parses like an empty text, and like every other text that is no JSON
    const json = parsedJson(event.data ?? "");
    if (json === NOT_JSON) continue;
    if (isRecord(json) && isRecord(json.error)) throw errorOfEvent(json.error);
    yield responseOf(json);
  }
}

/**
 * The events of a `streamGenerateContent?alt=sse` body, parsed, in order. An `{ error }` event is the
 * call's failure, thrown as the HTTP status it names; an event that is no response fails the call. A
 * reader that stops early cancels the body.
 */
export async function* eventsOf(body: ReadableStream<Uint8Array>): AsyncGenerator<GeminiResponse> {
  const decoder = new TextDecoder();
  const events = new EventReader();
  for await (const chunk of body)
    yield* responsesOf(events.push(decoder.decode(chunk, { stream: true })));
  yield* responsesOf(endOf(events, decoder));
}
