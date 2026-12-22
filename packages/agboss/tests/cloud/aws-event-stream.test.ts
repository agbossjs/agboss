/** #1618 AC5: the `application/vnd.amazon.eventstream` decoder — framing, CRC32, every header type, any split of the bytes. */
import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  AwsEventStreamDecoder,
  AwsEventStreamError,
  MAX_FRAME_BYTES,
} from "../../src/cloud/aws-event-stream.js";
import { encodeAwsFrame } from "./aws-event-stream-encoder.js";

const decode = (bytes: Uint8Array) => new AwsEventStreamDecoder().push(bytes);

/** A frame with headers of any type, written by hand: [name, type byte, value bytes]. */
function rawFrame(
  headers: readonly (readonly [string, number, Uint8Array])[],
  payload = "",
): Uint8Array {
  const head = Buffer.concat(
    headers.map(([name, type, value]) =>
      Buffer.concat([Buffer.from([name.length]), Buffer.from(name), Buffer.from([type]), value]),
    ),
  );
  const body = Buffer.from(payload);
  const prelude = Buffer.alloc(12);
  prelude.writeUInt32BE(12 + head.length + body.length + 4, 0);
  prelude.writeUInt32BE(head.length, 4);
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
  const message = Buffer.concat([prelude, head, body]);
  const trailer = Buffer.alloc(4);
  trailer.writeUInt32BE(crc32(message));
  return new Uint8Array(Buffer.concat([message, trailer]));
}

const be = (size: number, write: (buffer: Buffer) => void): Uint8Array => {
  const buffer = Buffer.alloc(size);
  write(buffer);
  return new Uint8Array(buffer);
};
const str = (text: string): Uint8Array =>
  new Uint8Array(
    Buffer.concat([be(2, (b) => b.writeUInt16BE(Buffer.byteLength(text))), Buffer.from(text)]),
  );
const MESSAGE_TYPE = [":message-type", 7, str("event")] as const;

describe("#1618 AC5: frames", () => {
  it("decodes an event: its type, payload and headers", () => {
    const [event] = decode(encodeAwsFrame({ eventType: "contentBlockDelta", payload: '{"a":1}' }));

    expect(event).toMatchObject({
      messageType: "event",
      eventType: "contentBlockDelta",
      exceptionType: undefined,
    });
    expect(new TextDecoder().decode(event?.payload)).toBe('{"a":1}');
    expect(event?.headers[":content-type"]).toBe("application/json");
  });

  it("decodes an exception with its type, and an error with its code", () => {
    const [exception] = decode(
      encodeAwsFrame({
        messageType: "exception",
        exceptionType: "throttlingException",
        payload: "{}",
      }),
    );
    const [error] = decode(
      rawFrame([
        [":message-type", 7, str("error")],
        [":error-code", 7, str("InternalFailure")],
      ]),
    );

    expect(exception).toMatchObject({
      messageType: "exception",
      exceptionType: "throttlingException",
    });
    expect(error).toMatchObject({ messageType: "error", exceptionType: "InternalFailure" });
  });

  it("reads every header type: boolean, byte, short, int, long, bytes, string, timestamp, uuid", () => {
    const [event] = decode(
      rawFrame([
        MESSAGE_TYPE,
        ["t", 0, new Uint8Array()],
        ["f", 1, new Uint8Array()],
        ["byte", 2, Uint8Array.of(0xfe)],
        ["short", 3, be(2, (b) => b.writeInt16BE(-300))],
        ["int", 4, be(4, (b) => b.writeInt32BE(-70000))],
        ["long", 5, be(8, (b) => b.writeBigInt64BE(-5000000000n))],
        ["bytes", 6, Uint8Array.from([0, 2, 0xab, 0xcd])],
        ["stamp", 8, be(8, (b) => b.writeBigInt64BE(1700000000000n))],
        ["uuid", 9, Uint8Array.from({ length: 16 }, (_, i) => i)],
      ]),
    );

    expect(event?.headers).toMatchObject({
      t: "true",
      f: "false",
      byte: "-2",
      short: "-300",
      int: "-70000",
      long: "-5000000000",
      bytes: "abcd",
      stamp: "1700000000000",
      uuid: "000102030405060708090a0b0c0d0e0f",
    });
  });

  it("refuses an unknown header type, a header cut short, and an unknown message type", () => {
    expect(() => decode(rawFrame([MESSAGE_TYPE, ["x", 42, new Uint8Array()]]))).toThrow(
      /unknown type 42/,
    );
    expect(() => decode(rawFrame([MESSAGE_TYPE, ["x", 4, Uint8Array.of(0, 0)]]))).toThrow(
      /cut short/,
    );
    expect(() => decode(rawFrame([MESSAGE_TYPE, ["x", 7, Uint8Array.of(0, 9, 65)]]))).toThrow(
      /cut short/,
    );
    expect(() => decode(rawFrame([MESSAGE_TYPE, ["x", 6, Uint8Array.of(0)]]))).toThrow(/cut short/);
    expect(() => decode(rawFrame([[":message-type", 7, str("weird")]]))).toThrow(
      /message type weird/,
    );
    expect(() => decode(rawFrame([]))).toThrow(AwsEventStreamError);
  });
});

describe("#1618 AC5: the bytes arrive in any pieces", () => {
  const frames = [
    encodeAwsFrame({ eventType: "a", payload: "1" }),
    encodeAwsFrame({ eventType: "b", payload: "22" }),
    encodeAwsFrame({ eventType: "c", payload: "" }),
  ];
  const all = Buffer.concat(frames);

  it.each([1, 2, 5, 11, 12, 13, 64, all.length])(
    "is decoded the same in chunks of %s bytes",
    (size) => {
      const decoder = new AwsEventStreamDecoder();
      const events: string[] = [];
      for (let at = 0; at < all.length; at += size)
        for (const event of decoder.push(all.subarray(at, at + size)))
          events.push(String(event.eventType));

      expect(events).toEqual(["a", "b", "c"]);
      expect(decoder.pending).toBe(false);
    },
  );

  it("holds the bytes of a frame it has not yet whole", () => {
    const decoder = new AwsEventStreamDecoder();

    expect(decoder.push(all.subarray(0, 5))).toEqual([]);
    expect(decoder.pending).toBe(true);
  });
});

describe("#1618 AC5: checksums and bounds", () => {
  const good = encodeAwsFrame({ eventType: "x", payload: "payload" });
  const flipped = (index: number): Uint8Array => {
    const copy = good.slice();
    copy[index] = (copy[index] ?? 0) ^ 0x80;
    return copy;
  };

  it("refuses a bit flipped in the prelude's checksum, before waiting for the rest of the frame", () => {
    expect(() => decode(flipped(9).subarray(0, 12))).toThrow(/prelude checksum/);
  });

  it("refuses a bit flipped in a length, which the prelude checksum covers", () => {
    expect(() => decode(flipped(2))).toThrow(/prelude checksum/);
    expect(() => decode(flipped(6))).toThrow(/prelude checksum/);
  });

  it("refuses a bit flipped in the headers, the payload or the trailer: the message checksum", () => {
    for (const index of [14, good.length - 6, good.length - 1])
      expect(() => decode(flipped(index))).toThrow(/checksum does not match/);
  });

  it("refuses a length past the cap and one under the smallest frame, with a prelude that checks", () => {
    const prelude = (total: number, headers: number): Uint8Array => {
      const bytes = Buffer.alloc(12);
      bytes.writeUInt32BE(total, 0);
      bytes.writeUInt32BE(headers, 4);
      bytes.writeUInt32BE(crc32(bytes.subarray(0, 8)), 8);
      return new Uint8Array(bytes);
    };

    expect(() => decode(prelude(MAX_FRAME_BYTES + 1, 0))).toThrow(/out of bounds/);
    expect(() => decode(prelude(15, 0))).toThrow(/out of bounds/);
    expect(() => decode(prelude(100, 200))).toThrow(/headers are longer/);
    expect(MAX_FRAME_BYTES).toBe(16 * 1024 * 1024);
  });

  it("takes a large payload as one frame", () => {
    const payload = "x".repeat(1_000_000);

    const [event] = decode(encodeAwsFrame({ eventType: "big", payload }));

    expect(event?.payload.byteLength).toBe(1_000_000);
  });

  it("is lost for good after a bad frame: a decoder does not skip it", () => {
    const decoder = new AwsEventStreamDecoder();

    expect(() => decoder.push(flipped(14))).toThrow(AwsEventStreamError);
  });
});
