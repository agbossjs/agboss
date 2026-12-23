/**
 * #1614: a queued root's payload — the `{ input, contexts }` envelope — sealed under `PiiKeyPurpose.RootQueueSeal` with the
 * AAD `${tenantId}:${executionId}`: it round-trips, opens under the previous key of a rotation, is refused moved to another
 * row, and its parser keeps a field a later build adds (`traceparent`, #1611).
 */
import { randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  isUndecodable,
  openedQueuedPayload,
  queuedPayloadOf,
} from "../../src/app/root-queue-payload.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import type { PayloadCompressor } from "../../src/storage/compression.js";
import { PayloadCodec } from "../../src/storage/payload-codec.js";
import { Compression } from "../../src/storage/zlib-codecs.js";
import { bytes, kilobytes } from "../../src/units/index.js";

const SITE = {
  tenantId: "t-1",
  executionId: "e-1",
  ownerId: "o-1",
  threadId: "th-1",
  workflow: "wf",
  start: "Start",
};
const PAYLOAD = {
  input: { note: "alice@example.com" },
  contexts: { tenant: { tenantId: "t-1", weight: 1 }, execution: {} },
};

describe("#1614: the sealed root-queue payload", () => {
  it("AC2: round-trips under a key, and the stored text holds no plain value", async () => {
    const stored = await queuedPayloadOf({ key: "k1" }, SITE, PAYLOAD);

    expect(stored).not.toContain("alice");
    expect(await openedQueuedPayload({ key: "k1" }, SITE, stored)).toEqual(PAYLOAD);
  });

  it("AC2: is plain JSON without a key, and a plain row is refused once keys are configured (no downgrade)", async () => {
    const stored = await queuedPayloadOf(undefined, SITE, PAYLOAD);

    expect(JSON.parse(stored)).toEqual(PAYLOAD);
    expect(await openedQueuedPayload(undefined, SITE, stored)).toEqual(PAYLOAD);
    expect(await openedQueuedPayload({ key: "k1" }, SITE, stored)).toBeUndefined();
  });

  it("AC2: security: a sealed payload copied onto a row of another owner, thread, workflow or start is refused", async () => {
    const stored = await queuedPayloadOf({ key: "k1" }, SITE, PAYLOAD);

    for (const other of [
      { ownerId: "o-2" },
      { ownerId: undefined },
      { threadId: "th-2" },
      { workflow: "other" },
      { start: "Other" },
    ])
      expect(
        await openedQueuedPayload({ key: "k1" }, { ...SITE, ...other }, stored),
      ).toBeUndefined();
    expect(await openedQueuedPayload({ key: "k1" }, SITE, stored)).toEqual(PAYLOAD);
  });

  it("AC2: is refused for another execution or tenant (the AAD), another key, a sealed text with no key, or damage", async () => {
    const stored = await queuedPayloadOf({ key: "k1" }, SITE, PAYLOAD);

    expect(
      await openedQueuedPayload({ key: "k1" }, { ...SITE, executionId: "e-2" }, stored),
    ).toBeUndefined();
    expect(
      await openedQueuedPayload({ key: "k1" }, { ...SITE, tenantId: "t-2" }, stored),
    ).toBeUndefined();
    expect(await openedQueuedPayload({ key: "k2" }, SITE, stored)).toBeUndefined();
    expect(await openedQueuedPayload(undefined, SITE, stored)).toBeUndefined();
    expect(
      await openedQueuedPayload({ key: "k1" }, SITE, `${stored.slice(0, -4)}AAAA`),
    ).toBeUndefined();
    expect(await openedQueuedPayload({ key: "k1" }, SITE, "AAAA")).toBeUndefined();
    expect(await openedQueuedPayload({ key: "k1" }, SITE, "")).toBeUndefined();
  });

  it("AC2: opens under the previous key of a rotation", async () => {
    const stored = await queuedPayloadOf({ key: "old" }, SITE, PAYLOAD);

    expect(await openedQueuedPayload({ key: "new", previousKey: "old" }, SITE, stored)).toEqual(
      PAYLOAD,
    );
    expect(await openedQueuedPayload({ key: "new" }, SITE, stored)).toBeUndefined();
  });

  it("AC2: the envelope is not strict: a field a later build adds is kept, and a text that is no envelope is refused", async () => {
    const later = JSON.stringify({ ...PAYLOAD, traceparent: "00-abc-def-01" });

    expect(await openedQueuedPayload(undefined, SITE, later)).toMatchObject({
      ...PAYLOAD,
      traceparent: "00-abc-def-01",
    });
    expect(
      await openedQueuedPayload(undefined, SITE, JSON.stringify({ input: 1 })),
    ).toBeUndefined();
    expect(await openedQueuedPayload(undefined, SITE, "{not json")).toBeUndefined();
    expect(await openedQueuedPayload(undefined, SITE, JSON.stringify([1, 2]))).toBeUndefined();
  });

  it("AC2: each seal is its own: the same payload sealed twice differs", async () => {
    expect(await queuedPayloadOf({ key: "k" }, SITE, PAYLOAD)).not.toBe(
      await queuedPayloadOf({ key: "k" }, SITE, PAYLOAD),
    );
  });

  it("AC2: the envelope's contexts is an object: a string, a number, null, an array or no contexts is no envelope", async () => {
    for (const contexts of ["tenant", 7, null, [], [{ tenant: {} }], undefined])
      expect(
        await openedQueuedPayload(undefined, SITE, JSON.stringify({ input: 1, contexts })),
      ).toBeUndefined();
    expect(
      await openedQueuedPayload(undefined, SITE, JSON.stringify({ input: 1, contexts: {} })),
    ).toEqual({ input: 1, contexts: {} });
  });

  it("AC2: a sealed envelope that is no envelope is refused too, whatever opened it", async () => {
    const keys = { key: "k1" };
    for (const payload of [{ input: 1, contexts: "x" }, { input: 1, contexts: null }, { input: 1 }])
      expect(
        await openedQueuedPayload(keys, SITE, await queuedPayloadOf(keys, SITE, payload as never)),
      ).toBeUndefined();
  });

  it("AC2: security: text beyond ASCII is sealed as UTF-8 and opens whole, and a seal is base64 with the iv and the tag around the body", async () => {
    const keys = { key: "k1" };
    const payload = { input: { note: "Привет, мир — €" }, contexts: PAYLOAD.contexts };
    const stored = await queuedPayloadOf(keys, SITE, payload);

    expect(await openedQueuedPayload(keys, SITE, stored)).toEqual(payload);
    expect(Buffer.from(stored, "base64").length).toBe(
      12 + Buffer.byteLength(JSON.stringify(payload), "utf8") + 16,
    );
  });
});

/** A payload of about 60 KB that shrinks, with characters beyond ASCII and escapes: it must come back as it went. */
const LARGE = {
  input: { note: 'Привет, мир — € "q" \\ \n'.repeat(2_500), n: [1, 2.5, null, true] },
  contexts: PAYLOAD.contexts,
};
const SMALL_MIN = (
  codecOf: (options: { minBytes: ReturnType<typeof bytes> }) => PayloadCompressor,
) => new PayloadCodec(codecOf({ minBytes: kilobytes(1) }));

describe("#1689: the compressed root-queue payload", () => {
  it("compress → encrypt: a sealed payload is smaller than the same one uncompressed, holds no plain value and opens byte-exact", async () => {
    const codec = SMALL_MIN(Compression.zstd);
    const keys = { key: "k1" };

    const stored = await queuedPayloadOf(keys, SITE, LARGE, codec);
    const uncompressed = await queuedPayloadOf(keys, SITE, LARGE);

    expect(stored.length).toBeLessThan(uncompressed.length / 4);
    expect(stored).not.toContain("Привет");
    expect(await openedQueuedPayload(keys, SITE, stored, codec)).toEqual(LARGE);
    // what the seal holds is the codec's binary envelope: the very bytes `encode` made, plus iv and tag
    const sealedBinary = await codec.encode(Buffer.from(JSON.stringify(LARGE)), { isBinary: true });
    expect(Buffer.from(stored, "base64").length).toBe(12 + sealedBinary.byteLength + 16);
  });

  it("without a seal the row is the codec's text envelope, and it expands to the payload as it was", async () => {
    const codec = SMALL_MIN(Compression.gzip);

    const stored = await queuedPayloadOf(undefined, SITE, LARGE, codec);

    expect(stored.startsWith("agboss:cmp:v1:gzip:")).toBe(true);
    expect(await openedQueuedPayload(undefined, SITE, stored, codec)).toEqual(LARGE);
    expect(JSON.stringify(await openedQueuedPayload(undefined, SITE, stored, codec))).toBe(
      JSON.stringify(LARGE),
    );
  });

  it.each([
    ["zstd", Compression.zstd],
    ["gzip", Compression.gzip],
    ["brotli", Compression.brotli],
    ["deflate", Compression.deflate],
  ] as const)("%s, sealed and plain, round-trips", async (_id, codecOf) => {
    const codec = SMALL_MIN(codecOf);

    for (const keys of [undefined, { key: "k1" }])
      expect(
        await openedQueuedPayload(
          keys,
          SITE,
          await queuedPayloadOf(keys, SITE, LARGE, codec),
          codec,
        ),
      ).toEqual(LARGE);
  });

  it("a payload under minBytes, or one that does not shrink, is stored exactly as without a codec (0.1.3's row)", async () => {
    const codec = new PayloadCodec(Compression.zstd());
    const noise = {
      input: { blob: randomBytes(6_000).toString("base64") },
      contexts: PAYLOAD.contexts,
    };

    expect(await queuedPayloadOf(undefined, SITE, PAYLOAD, codec)).toBe(
      await queuedPayloadOf(undefined, SITE, PAYLOAD),
    );
    expect(
      await queuedPayloadOf(
        undefined,
        SITE,
        noise,
        new PayloadCodec(Compression.zstd({ minBytes: bytes(1) })),
      ),
    ).toBe(await queuedPayloadOf(undefined, SITE, noise));
    // sealed: the same bytes under the seal (its length is iv + body + tag, the body the JSON)
    const sealed = await queuedPayloadOf({ key: "k" }, SITE, PAYLOAD, codec);
    expect(Buffer.from(sealed, "base64").length).toBe(
      12 + Buffer.byteLength(JSON.stringify(PAYLOAD)) + 16,
    );
  });

  it("a row written without a codec reads with one, and a row written with one reads with another that knows its codec", async () => {
    const written = await queuedPayloadOf({ key: "k" }, SITE, PAYLOAD);
    expect(await openedQueuedPayload({ key: "k" }, SITE, written, new PayloadCodec())).toEqual(
      PAYLOAD,
    );

    const gzipped = await queuedPayloadOf(undefined, SITE, LARGE, SMALL_MIN(Compression.gzip));
    // compression turned off, or rotated to another built-in: the built-ins are always known
    expect(await openedQueuedPayload(undefined, SITE, gzipped, new PayloadCodec())).toEqual(LARGE);
    expect(
      await openedQueuedPayload(undefined, SITE, gzipped, new PayloadCodec(Compression.zstd())),
    ).toEqual(LARGE);
  });

  it("rotation to a codec of the application's own: its old rows read through additionalDecoders, and without it they are UnknownCompressionCodec", async () => {
    // a codec of the application's own that shrinks: the row is its envelope
    const packing: PayloadCompressor = {
      codecId: "pack-1",
      minBytes: bytes(1),
      compress: (plain) => gzipSync(plain),
      decompress: (packed) => gunzipSync(packed),
    };
    const stored = await queuedPayloadOf({ key: "k" }, SITE, LARGE, new PayloadCodec(packing));

    expect(
      await openedQueuedPayload(
        { key: "k" },
        SITE,
        stored,
        new PayloadCodec(Compression.zstd(), [packing]),
      ),
    ).toEqual(LARGE);
    await expect(
      openedQueuedPayload({ key: "k" }, SITE, stored, new PayloadCodec(Compression.zstd())),
    ).rejects.toBeInstanceOf(StoreError.UnknownCompressionCodec);
  });

  it("a payload that expands past maxDecompressedBytes is StoreError.PayloadTooLarge, never held whole", async () => {
    const written = await queuedPayloadOf(undefined, SITE, LARGE, SMALL_MIN(Compression.zstd));
    const strict = new PayloadCodec(Compression.zstd({ maxDecompressedBytes: kilobytes(8) }));

    await expect(openedQueuedPayload(undefined, SITE, written, strict)).rejects.toBeInstanceOf(
      StoreError.PayloadTooLarge,
    );
  });

  it("corrupt compressed bytes are a refused row (undefined), not a throw, sealed or plain", async () => {
    const codec = SMALL_MIN(Compression.zstd);
    const plain = await queuedPayloadOf(undefined, SITE, LARGE, codec);
    const damaged = `${plain.slice(0, 40)}AAAA${plain.slice(44)}`;

    expect(await openedQueuedPayload(undefined, SITE, damaged, codec)).toBeUndefined();
    expect(
      await openedQueuedPayload(undefined, SITE, "agboss:cmp:v1:zstd:5", codec),
    ).toBeUndefined();
  });

  it("security: a compressed text with keys configured is a downgrade and is refused; a sealed one moved to another row is too", async () => {
    const codec = SMALL_MIN(Compression.zstd);
    const keys = { key: "k1" };
    const plain = await queuedPayloadOf(undefined, SITE, LARGE, codec);
    const sealed = await queuedPayloadOf(keys, SITE, LARGE, codec);

    expect(await openedQueuedPayload(keys, SITE, plain, codec)).toBeUndefined();
    expect(
      await openedQueuedPayload(keys, { ...SITE, threadId: "other" }, sealed, codec),
    ).toBeUndefined();
    expect(await openedQueuedPayload({ key: "k2" }, SITE, sealed, codec)).toBeUndefined();
    expect(await openedQueuedPayload(keys, SITE, sealed, codec)).toEqual(LARGE);
  });

  it("an envelope that is not an input and contexts is refused after it expands", async () => {
    const codec = SMALL_MIN(Compression.zstd);
    const odd = { input: "x".repeat(5_000), contexts: "no" };

    expect(
      await openedQueuedPayload(
        undefined,
        SITE,
        await queuedPayloadOf(undefined, SITE, odd as never, codec),
        codec,
      ),
    ).toBeUndefined();
  });

  it("refuses a payload past the compressor's maxDecompressedBytes up front, with the typed error, writing nothing", async () => {
    const strict = new PayloadCodec(
      Compression.zstd({ minBytes: bytes(1), maxDecompressedBytes: kilobytes(8) }),
    );

    for (const keys of [undefined, { key: "k" }]) {
      const refused = await queuedPayloadOf(keys, SITE, LARGE, strict).catch(
        (error: unknown) => error,
      );

      expect(refused).toBeInstanceOf(StoreError.PayloadTooLarge);
      expect(refused).toMatchObject({ codec: "zstd", maxDecompressedBytes: kilobytes(8) });
    }
    // exactly at the limit is taken, and it reads back
    const size = Buffer.byteLength(JSON.stringify(PAYLOAD));
    const exact = new PayloadCodec(Compression.zstd({ maxDecompressedBytes: bytes(size) }));
    expect(
      await openedQueuedPayload(
        undefined,
        SITE,
        await queuedPayloadOf(undefined, SITE, PAYLOAD, exact),
        exact,
      ),
    ).toEqual(PAYLOAD);
    const under = new PayloadCodec(Compression.zstd({ maxDecompressedBytes: bytes(size - 1) }));
    await expect(queuedPayloadOf(undefined, SITE, PAYLOAD, under)).rejects.toBeInstanceOf(
      StoreError.PayloadTooLarge,
    );
  });

  it("a codec that compresses nothing has no limit to refuse by: a large payload is queued as it always was", async () => {
    const stored = await queuedPayloadOf(undefined, SITE, LARGE, new PayloadCodec());

    expect(JSON.parse(stored)).toEqual(LARGE);
  });

  it("isUndecodable is true for an unknown codec and an over-limit payload, and for nothing else", () => {
    expect(isUndecodable(new StoreError.UnknownCompressionCodec({ codec: "x" }))).toBe(true);
    expect(
      isUndecodable(new StoreError.PayloadTooLarge({ codec: "x", maxDecompressedBytes: 1 })),
    ).toBe(true);
    expect(isUndecodable(new StoreError.UnreadableRecord({ record: "r", fields: "f" }))).toBe(
      false,
    );
    expect(isUndecodable(new Error("x"))).toBe(false);
    expect(isUndecodable(undefined)).toBe(false);
  });
});
