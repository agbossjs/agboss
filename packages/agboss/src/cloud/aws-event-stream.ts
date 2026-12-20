import { crc32 } from "node:zlib";

/**
 * `application/vnd.amazon.eventstream` with no SDK (#1618): the binary framing of Bedrock's
 * `ConverseStream`. A frame is a 12-byte prelude (total length, headers length, the CRC32 of those eight
 * bytes), the headers, the payload and the CRC32 of everything before it. The decoder takes the bytes as
 * the body brings them — split anywhere, even one byte at a time — and gives each complete, verified
 * frame; a frame whose length or checksum is wrong is a stream that is lost, never one that is skipped.
 */

/** The largest frame taken: the service's own bound on one event. */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

const PRELUDE_BYTES = 12;
const TRAILER_BYTES = 4;
const MIN_FRAME_BYTES = PRELUDE_BYTES + TRAILER_BYTES;

/** A frame that cannot be read: a length out of bounds, a checksum that does not match, a header that is cut. */
export class AwsEventStreamError extends Error {
  override name = "AwsEventStreamError";
}

/** What kind of frame it is (`:message-type`). */
export type AwsMessageType = "event" | "exception" | "error";

/** One frame, decoded. */
export interface AwsEvent {
  readonly messageType: AwsMessageType;
  /** `:event-type` of an event. */
  readonly eventType: string | undefined;
  /** `:exception-type` of an exception (`throttlingException`), `:error-code` of an error. */
  readonly exceptionType: string | undefined;
  readonly payload: Uint8Array;
  /** Every header as text: a number or a boolean as its text, bytes as hex. */
  readonly headers: Readonly<Record<string, string>>;
}

const fail = (message: string): AwsEventStreamError => new AwsEventStreamError(message);

/** The size of each header type's value that has a fixed one (the others carry a length). */
const FIXED_SIZES: ReadonlyMap<number, number> = new Map([
  [0, 0],
  [1, 0],
  [2, 1],
  [3, 2],
  [4, 4],
  [5, 8],
  [8, 8],
  [9, 16],
]);

/** A fixed-size value as text: a boolean, a number, a timestamp (epoch milliseconds) or a UUID in hex. */
function fixedText(view: DataView, type: number, at: number): string {
  switch (type) {
    case 0:
      return "true";
    case 1:
      return "false";
    case 2:
      return String(view.getInt8(at));
    case 3:
      return String(view.getInt16(at));
    case 4:
      return String(view.getInt32(at));
    case 9:
      return Buffer.from(view.buffer, view.byteOffset + at, 16).toString("hex");
    default:
      return String(view.getBigInt64(at));
  }
}

/** A header's value of the type at `at`: its text and where the next header starts. */
function headerValueOf(view: DataView, at: number, end: number): { text: string; next: number } {
  const type = view.getUint8(at);
  const start = at + 1;
  if (type === 6 || type === 7) {
    // the view runs to the frame's trailer, so the two bytes of the length are always there to read
    const length = view.getUint16(start);
    if (start + 2 + length > end) throw fail("a header's value is cut short");
    const bytes = Buffer.from(view.buffer, view.byteOffset + start + 2, length);
    return {
      text: type === 7 ? bytes.toString("utf8") : bytes.toString("hex"),
      next: start + 2 + length,
    };
  }
  const size = FIXED_SIZES.get(type);
  if (size === undefined) throw fail(`a header has the unknown type ${String(type)}`);
  if (start + size > end) throw fail("a header's value is cut short");
  return { text: fixedText(view, type, start), next: start + size };
}

/** The header at `at` put in `headers`; where the next one starts. */
function headerInto(
  headers: Record<string, string>,
  view: DataView,
  at: number,
  to: number,
): number {
  const nameLength = view.getUint8(at);
  const nameEnd = at + 1 + nameLength;
  if (nameEnd >= to) throw fail("a header's name is cut short");
  const name = new TextDecoder().decode(
    new Uint8Array(view.buffer, view.byteOffset + at + 1, nameLength),
  );
  const { text, next } = headerValueOf(view, nameEnd, to);
  headers[name] = text;
  return next;
}

/** The headers of a frame, by name (the loop's body is one call: a mutant that empties it cannot hang). */
function headersOf(view: DataView, from: number, to: number): Record<string, string> {
  const headers: Record<string, string> = {};
  for (let at = from; at < to;) at = headerInto(headers, view, at, to);
  return headers;
}

function messageTypeOf(headers: Readonly<Record<string, string>>): AwsMessageType {
  const type = headers[":message-type"];
  if (type === "event" || type === "exception" || type === "error") return type;
  throw fail(`a frame has the message type ${String(type)}`);
}

/** The frame in `bytes`, whose length and prelude were checked; its message checksum is checked here. */
function frameOf(bytes: Uint8Array): AwsEvent {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const total = bytes.byteLength;
  if (crc32(bytes.subarray(0, total - TRAILER_BYTES)) !== view.getUint32(total - TRAILER_BYTES))
    throw fail("a frame's checksum does not match");
  const headersLength = view.getUint32(4);
  const headersEnd = PRELUDE_BYTES + headersLength;
  const headers = headersOf(view, PRELUDE_BYTES, headersEnd);
  return {
    messageType: messageTypeOf(headers),
    eventType: headers[":event-type"],
    exceptionType: headers[":exception-type"] ?? headers[":error-code"],
    payload: bytes.slice(headersEnd, total - TRAILER_BYTES),
    headers,
  };
}

/** The frame of `total` bytes at `at` added to `events`; where the next frame starts. */
function taken(events: AwsEvent[], bytes: Uint8Array, at: number, total: number): number {
  events.push(frameOf(bytes.subarray(at, at + total)));
  return at + total;
}

/** The decoder of one stream: bytes in, frames out. */
export class AwsEventStreamDecoder {
  #held: Uint8Array = new Uint8Array(0);

  /** Whether bytes of a frame are held that have not completed it. */
  get pending(): boolean {
    return this.#held.byteLength > 0;
  }

  /** The frames `chunk` completes, in order. @throws AwsEventStreamError for a frame that is wrong. */
  push(chunk: Uint8Array): readonly AwsEvent[] {
    const bytes = new Uint8Array(this.#held.byteLength + chunk.byteLength);
    bytes.set(this.#held);
    bytes.set(chunk, this.#held.byteLength);
    const events: AwsEvent[] = [];
    let at = 0;
    // every whole frame, in order; the loop's body is one call, so a mutant that empties it cannot hang
    for (
      let total = this.#lengthAt(bytes, at);
      at + total <= bytes.byteLength;
      total = this.#lengthAt(bytes, at)
    )
      at = taken(events, bytes, at, total);
    this.#held = bytes.slice(at);
    return events;
  }

  /** The length of the frame at `at` once its prelude is whole and right; endless (never whole yet) while it is not. */
  #lengthAt(bytes: Uint8Array, at: number): number {
    if (bytes.byteLength - at < PRELUDE_BYTES) return Number.POSITIVE_INFINITY;
    const view = new DataView(bytes.buffer, bytes.byteOffset + at, PRELUDE_BYTES);
    if (crc32(bytes.subarray(at, at + 8)) !== view.getUint32(8))
      throw fail("a frame's prelude checksum does not match");
    const total = view.getUint32(0);
    const headers = view.getUint32(4);
    if (total < MIN_FRAME_BYTES || total > MAX_FRAME_BYTES)
      throw fail(`a frame's length ${String(total)} is out of bounds`);
    if (headers > total - MIN_FRAME_BYTES)
      throw fail("a frame's headers are longer than the frame");
    return total;
  }
}
