import { AwsEventStreamDecoder, type AwsEvent } from "../../cloud/aws-event-stream.js";
import { parsedJson, NOT_JSON } from "../calls/event-stream.js";
import { EventStreamError } from "../calls/event-stream-guard.js";
import { errorOfException } from "./bedrock-errors.js";

/** One event of a `ConverseStream`: its name and its JSON payload. */
export interface ConverseEvent {
  readonly type: string;
  readonly payload: unknown;
}

/** The payload of a frame as JSON; one that is none is a stream that cannot be read. */
function payloadOf(event: AwsEvent): unknown {
  const text = new TextDecoder().decode(event.payload);
  const parsed = parsedJson(text);
  if (parsed === NOT_JSON) throw new EventStreamError("a frame's payload is not JSON");
  return parsed;
}

/**
 * The events of an answer's binary body (`application/vnd.amazon.eventstream`), in order, as the body
 * brings them: a frame whose checksum is wrong ends the call (`AwsEventStreamError`), an exception frame
 * throws its `BedrockError`, without the `secrets` the request carried (#1619), and a body that ends in the middle of a frame is a cut stream.
 */
export async function* eventsOf(
  response: Response,
  secrets: readonly string[] = [],
): AsyncGenerator<ConverseEvent, void> {
  const body = response.body;
  if (body === null) return;
  const decoder = new AwsEventStreamDecoder();
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    for (const frame of decoder.push(chunk)) {
      if (frame.messageType !== "event")
        throw errorOfException(frame.exceptionType, payloadOf(frame), secrets);
      yield { type: frame.eventType ?? "", payload: payloadOf(frame) };
    }
  }
  if (decoder.pending) throw new EventStreamError("the stream ended in the middle of a frame");
}
