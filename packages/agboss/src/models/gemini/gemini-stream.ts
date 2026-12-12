import { EventReader, type ParsedEvent } from "../event-stream-lines.js";
import { GeminiApiError } from "./gemini-api.js";
import { responseOf, type GeminiResponse } from "./gemini-response.js";

/** An HTTP status for an error event with no numeric `code`: Google's status words, as the API would answer them. */
const STATUS_OF_WORD: Readonly<Record<string, number>> = {
  INVALID_ARGUMENT: 400,
  UNAUTHENTICATED: 401,
  PERMISSION_DENIED: 403,
  NOT_FOUND: 404,
  RESOURCE_EXHAUSTED: 429,
  INTERNAL: 500,
  UNAVAILABLE: 503,
  DEADLINE_EXCEEDED: 504,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The failure an `{ error }` event says, as the error of the call. */
function errorOfEvent(error: Record<string, unknown>): GeminiApiError {
  const { code, status, message } = error;
  const named = typeof status === "string" ? STATUS_OF_WORD[status] : undefined;
  const http = typeof code === "number" && Number.isInteger(code) ? code : (named ?? 500);
  const text = typeof message === "string" ? message.slice(0, 400) : "the stream failed";
  return new GeminiApiError(http, text, http === 401 ? "invalid_api_key" : undefined);
}

/** The JSON of an event's data; one that is no JSON (a keep-alive, a server's own line) says nothing. */
function jsonOf(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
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

/**
 * The events of a `streamGenerateContent?alt=sse` body, parsed, in order. An `{ error }` event is the
 * call's failure, thrown as the HTTP status it names; an event that is no response fails the call.
 */
export async function* eventsOf(body: ReadableStream<Uint8Array>): AsyncGenerator<GeminiResponse> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const events = new EventReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const parsed = done
        ? endOf(events, decoder)
        : events.push(decoder.decode(value, { stream: true }));
      for (const event of parsed) {
        const json = event.data === undefined ? undefined : jsonOf(event.data);
        if (json === undefined) continue;
        if (isRecord(json) && isRecord(json.error)) throw errorOfEvent(json.error);
        yield responseOf(json);
      }
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
