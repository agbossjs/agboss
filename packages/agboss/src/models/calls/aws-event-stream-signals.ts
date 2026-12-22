import { AwsEventStreamDecoder, type AwsEvent } from "../../cloud/aws-event-stream.js";
import { failureOfStatus } from "../model-failure.js";
import { statusOfException } from "../../cloud/aws-exception-status.js";
import { isRecord, parsedJson, type SignalScanner, type StreamSignal } from "./event-stream.js";

/**
 * What a `ConverseStream`'s frames say (#1618), for the guard that reads them as it reads server-sent
 * events: content is text, reasoning or a tool call (its start or a piece of its input); the stream is
 * complete at its `metadata` frame — the one that carries the usage the ledger needs; an exception frame is
 * a failed call: a throttle is a rate limit, an internal, unavailable or model-stream error the server's,
 * a validation or access error no failure of the provider. A frame that cannot be read — its checksum, its
 * length — throws, and the stream is lost.
 */

const hasText = (value: unknown): boolean => typeof value === "string" && value !== "";

/** Whether a delta carries something the user is shown or the loop acts on. */
function deltaCarriesContent(delta: unknown): boolean {
  if (!isRecord(delta)) return false;
  const reasoning = isRecord(delta.reasoningContent) ? delta.reasoningContent : {};
  const toolUse = isRecord(delta.toolUse) ? delta.toolUse : {};
  return (
    hasText(delta.text) ||
    hasText(toolUse.input) ||
    hasText(reasoning.text) ||
    hasText(reasoning.signature) ||
    hasText(reasoning.redactedContent)
  );
}

/** The frame's payload as JSON; a payload that is none is not a record (`NOT_JSON` is a symbol), so it says nothing. */
const payloadOf = (event: AwsEvent): unknown => parsedJson(new TextDecoder().decode(event.payload));

function signalsOfEvent(event: AwsEvent): StreamSignal[] {
  const payload = payloadOf(event);
  if (event.eventType === "metadata") return [{ kind: "end" }];
  if (!isRecord(payload)) return [];
  if (event.eventType === "contentBlockStart") {
    const start = isRecord(payload.start) ? payload.start : {};
    return isRecord(start.toolUse) ? [{ kind: "content" }] : [];
  }
  return event.eventType === "contentBlockDelta" && deltaCarriesContent(payload.delta)
    ? [{ kind: "content" }]
    : [];
}

function signalsOf(event: AwsEvent): StreamSignal[] {
  if (event.messageType === "event") return signalsOfEvent(event);
  const payload = payloadOf(event);
  const message =
    isRecord(payload) && typeof payload.message === "string"
      ? payload.message
      : "the stream failed";
  return [
    {
      kind: "error",
      message,
      // Stryker disable next-line StringLiteral: equivalent: the empty type and the server's own are both the status 500
      failure: failureOfStatus(statusOfException(event.exceptionType ?? "internalServerException")),
    },
  ];
}

export class AwsSignalScanner implements SignalScanner {
  readonly #decoder = new AwsEventStreamDecoder();
  #progressed = false;

  /**
   * A whole frame is progress, never a byte: a body that trickles bytes and completes no frame is a stall, which
   * the guard's `timeout` ends.
   */
  get progressed(): boolean {
    return this.#progressed;
  }

  push(bytes: Uint8Array): StreamSignal[] {
    const events = this.#decoder.push(bytes);
    this.#progressed = events.length > 0;
    return events.flatMap(signalsOf);
  }

  finish(): StreamSignal[] {
    return [];
  }
}
