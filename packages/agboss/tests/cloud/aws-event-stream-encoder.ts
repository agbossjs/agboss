import { crc32 } from "node:zlib";

/** One header of a frame the encoder writes (a string or a byte array: the types Bedrock uses). */
export interface AwsHeader {
  readonly name: string;
  readonly value: string | Uint8Array;
}

/** A frame as the service writes it: string headers `:message-type`, `:event-type` or `:exception-type`, a payload. */
export interface AwsFrame {
  readonly messageType?: "event" | "exception" | "error";
  readonly eventType?: string;
  readonly exceptionType?: string;
  readonly payload: string | Uint8Array;
  readonly extra?: readonly AwsHeader[];
}

function headerBytes(header: AwsHeader): Buffer {
  const name = Buffer.from(header.name);
  const value = typeof header.value === "string" ? Buffer.from(header.value) : header.value;
  const head = Buffer.alloc(1 + name.length + 1 + 2);
  head.writeUInt8(name.length, 0);
  name.copy(head, 1);
  head.writeUInt8(typeof header.value === "string" ? 7 : 6, 1 + name.length);
  head.writeUInt16BE(value.length, 1 + name.length + 1);
  return Buffer.concat([head, value]);
}

/**
 * One frame's bytes, checksums right (for the tests of the decoder and for the recorded streams of
 * Bedrock's fixtures: nothing in the runtime writes a frame).
 */
export function encodeAwsFrame(frame: AwsFrame): Uint8Array {
  const headers = Buffer.concat(
    [
      { name: ":message-type", value: frame.messageType ?? "event" },
      ...(frame.eventType === undefined ? [] : [{ name: ":event-type", value: frame.eventType }]),
      ...(frame.exceptionType === undefined
        ? []
        : [{ name: ":exception-type", value: frame.exceptionType }]),
      { name: ":content-type", value: "application/json" },
      ...(frame.extra ?? []),
    ].map(headerBytes),
  );
  const payload = typeof frame.payload === "string" ? Buffer.from(frame.payload) : frame.payload;
  const total = 12 + headers.length + payload.length + 4;
  const prelude = Buffer.alloc(12);
  prelude.writeUInt32BE(total, 0);
  prelude.writeUInt32BE(headers.length, 4);
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
  const body = Buffer.concat([prelude, headers, payload]);
  const trailer = Buffer.alloc(4);
  trailer.writeUInt32BE(crc32(body), 0);
  return new Uint8Array(Buffer.concat([body, trailer]));
}
