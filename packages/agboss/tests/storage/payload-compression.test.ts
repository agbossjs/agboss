/**
 * #1661 AC1: `@DatabaseStorage({ compression })` compresses what a checkpoint holds before it is sealed
 * (`compress → encrypt`), reads rows written uncompressed or with another codec, refuses a payload that would expand
 * past `maxDecompressedBytes` before it is held whole, and delivers every value, 10,080 candles included, as it was.
 */
import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  type BaseCheckpointSaver,
  type RunnableConfig,
  emptyCheckpoint,
  MemorySaver,
} from "../../src/langchain-adapter/index.js";
import { CompressingCheckpointSaver } from "../../src/app/compressing-checkpointer.js";
import { SealingCheckpointSaver } from "../../src/app/sealed-checkpointer.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { Compression } from "../../src/storage/zlib-codecs.js";
import type { PayloadCompressor } from "../../src/storage/compression.js";
import { PayloadCodec } from "../../src/storage/payload-codec.js";
import { bytes, kilobytes, megabytes } from "../../src/units/index.js";

const config = (thread = "thread-1"): RunnableConfig => ({
  configurable: { thread_id: thread, checkpoint_ns: "" },
});
const META = { source: "loop", step: 1, parents: {} } as const;
const checkpoint = (id: string, values: Record<string, unknown>) => ({
  ...emptyCheckpoint(),
  id,
  channel_values: values,
  channel_versions: Object.fromEntries(Object.keys(values).map((channel) => [channel, 1])),
});

/** A week of minute bars: 10,080 candles, about a megabyte as JSON. */
const candles = () =>
  Array.from({ length: 10_080 }, (_, minute) => ({
    t: 1_700_000_000 + minute * 60,
    o: 100 + (minute % 17) / 10,
    h: 101 + (minute % 13) / 10,
    l: 99 + (minute % 11) / 10,
    c: 100 + (minute % 7) / 10,
    v: 1_000 + (minute % 29),
  }));

const text = (value: string): Uint8Array => Buffer.from(value);
const repeated = text("0123456789 abcdefghij ".repeat(2_000));

/** A codec of the application's own, to rotate to: reverses the bytes (lossless, pointless, enough to tell it apart). */
const reversing = (codecId: string, extra: Partial<PayloadCompressor> = {}): PayloadCompressor => ({
  codecId,
  minBytes: bytes(1),
  compress: (plain) => Buffer.from(plain).reverse(),
  decompress: (compressed) => Buffer.from(compressed).reverse(),
  ...extra,
});

const BUILT_INS = [
  ["zstd", Compression.zstd],
  ["gzip", Compression.gzip],
  ["brotli", Compression.brotli],
  ["deflate", Compression.deflate],
] as const;

describe("#1661 AC1: PayloadCodec", () => {
  it.each(BUILT_INS)(
    "AC1: %s round-trips and shrinks a repetitive payload",
    async (id, codecOf) => {
      const codec = new PayloadCodec(codecOf());

      const stored = await codec.encode(repeated);

      expect(
        Buffer.from(stored)
          .toString()
          .startsWith(`agboss:cmp:v1:${id}:${String(repeated.length)}:`),
      ).toBe(true);
      expect(stored.byteLength).toBeLessThan(repeated.byteLength / 4);
      expect(Buffer.from(await codec.decode(stored)).equals(Buffer.from(repeated))).toBe(true);
    },
  );

  it.each(BUILT_INS)(
    "AC1: %s in the binary envelope (for the seal) round-trips, without base64's third more",
    async (id, codecOf) => {
      const codec = new PayloadCodec(codecOf());

      const text64 = await codec.encode(repeated);
      const binary = await codec.encode(repeated, { isBinary: true });

      expect(Buffer.from(binary).toString("latin1").startsWith(`agboss:cmp:v1b:${id}:`)).toBe(true);
      expect(binary.byteLength).toBeLessThan(text64.byteLength);
      expect(Buffer.from(await codec.decode(binary)).equals(Buffer.from(repeated))).toBe(true);
    },
  );

  it("AC1: a custom PayloadCompressor writes its own id and round-trips", async () => {
    // a codec that run-length packs: lossless, and it shrinks a repetitive payload
    const packing: PayloadCompressor = {
      codecId: "pack-1",
      minBytes: bytes(1),
      compress: (plain) => Buffer.from(gzipSync(plain)),
      decompress: (compressed) => gunzipSync(compressed),
    };
    const codec = new PayloadCodec(packing);

    const stored = await codec.encode(repeated);

    expect(Buffer.from(stored).toString().startsWith("agboss:cmp:v1:pack-1:")).toBe(true);
    expect(Buffer.from(await codec.decode(stored)).equals(Buffer.from(repeated))).toBe(true);
  });

  it("AC1: a payload below minBytes is stored raw, byte for byte (no overhead on a small row)", async () => {
    const codec = new PayloadCodec(Compression.zstd({ minBytes: kilobytes(4) }));
    const small = text("x".repeat(4_095));

    expect(await codec.encode(small)).toBe(small);
  });

  it("AC1: a payload that does not shrink is stored raw", async () => {
    const codec = new PayloadCodec(Compression.gzip({ minBytes: bytes(1) }));
    const noise = randomBytes(8_000);

    expect(await codec.encode(noise)).toBe(noise);
  });

  it("AC1: no compressor: nothing is compressed, and a row that is no envelope reads as it is", async () => {
    const codec = new PayloadCodec();

    expect(await codec.encode(repeated)).toBe(repeated);
    expect(await codec.decode(repeated)).toBe(repeated);
  });

  it("AC1: every built-in reads without being configured: switching compression off or to another codec strands nothing", async () => {
    for (const [, codecOf] of BUILT_INS) {
      const stored = await new PayloadCodec(codecOf()).encode(repeated);

      const read = await new PayloadCodec().decode(stored);

      expect(Buffer.from(read).equals(Buffer.from(repeated))).toBe(true);
    }
  });

  it("AC1: rotating to another codec: the old custom one reads through additionalDecoders, and without it is UnknownCompressionCodec", async () => {
    const old: PayloadCompressor = {
      codecId: "reverse-1",
      minBytes: bytes(1),
      compress: (plain) => gzipSync(plain),
      decompress: (compressed) => gunzipSync(compressed),
    };
    const stored = await new PayloadCodec(old).encode(repeated);

    const rotated = new PayloadCodec(Compression.zstd(), [old]);
    const lost = new PayloadCodec(Compression.zstd());

    expect(Buffer.from(await rotated.decode(stored)).equals(Buffer.from(repeated))).toBe(true);
    await expect(lost.decode(stored)).rejects.toBeInstanceOf(StoreError.UnknownCompressionCodec);
    await expect(lost.decode(stored)).rejects.toMatchObject({
      code: "store.unknown-compression-codec",
      codec: "reverse-1",
    });
  });

  it("AC1: a header that claims 5 MB over a payload that expands to 100 MB stops at maxDecompressedBytes: PayloadTooLarge", async () => {
    const bomb = gzipSync(Buffer.alloc(100 * 1024 * 1024));
    const forged = Buffer.from(
      `agboss:cmp:v1:gzip:${String(megabytes(5))}:${bomb.toString("base64url")}`,
    );
    const codec = new PayloadCodec();

    const refusal = await codec.decode(forged).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(refusal).toBeInstanceOf(StoreError.PayloadTooLarge);
    expect(refusal).toMatchObject({
      code: "store.payload-too-large",
      maxDecompressedBytes: megabytes(32),
    });
  });

  it("AC1: a header that claims more than the codec's limit is refused before anything is decompressed", async () => {
    let decompressed = false;
    const codec = new PayloadCodec(
      reversing("reverse-1", {
        maxDecompressedBytes: kilobytes(1),
        decompress: () => {
          decompressed = true;
          return Buffer.alloc(0);
        },
      }),
    );
    const forged = Buffer.from("agboss:cmp:v1:reverse-1:2048:AAAA");

    await expect(codec.decode(forged)).rejects.toBeInstanceOf(StoreError.PayloadTooLarge);
    expect(decompressed).toBe(false);
  });

  it("AC1: a custom codec's output over the limit is refused after it", async () => {
    const codec = new PayloadCodec(
      reversing("reverse-1", {
        maxDecompressedBytes: kilobytes(1),
        decompress: () => Buffer.alloc(5_000),
      }),
    );

    await expect(
      codec.decode(Buffer.from("agboss:cmp:v1:reverse-1:900:AAAA")),
    ).rejects.toBeInstanceOf(StoreError.PayloadTooLarge);
  });

  it("AC1: a payload that holds other than it says, or is corrupt, is an unreadable record, never a silent short value", async () => {
    const stored = Buffer.from(
      await new PayloadCodec(Compression.gzip()).encode(repeated),
    ).toString();
    const [, , , id = "", , data = ""] = stored.split(":");
    const codec = new PayloadCodec();

    await expect(codec.decode(Buffer.from(`agboss:cmp:v1:${id}:7:${data}`))).rejects.toBeInstanceOf(
      StoreError.UnreadableRecord,
    );
    await expect(
      codec.decode(Buffer.from(`agboss:cmp:v1:${id}:44000:AAAAAA`)),
    ).rejects.toBeInstanceOf(StoreError.UnreadableRecord);
    await expect(codec.decode(Buffer.from(`agboss:cmp:v1:${id}:x:${data}`))).rejects.toBeInstanceOf(
      StoreError.UnreadableRecord,
    );
  });

  it.each(["", "UPPER", "has space", "none", "x".repeat(33)])(
    "AC1: the codec id %j is refused",
    (codecId) => {
      expect(() => new PayloadCodec(reversing(codecId))).toThrow(/codecId/);
    },
  );
});

describe("#1661 AC1: the sealing checkpointer compresses, then encrypts", () => {
  const sealed = (inner: BaseCheckpointSaver, codec?: PayloadCodec) =>
    new SealingCheckpointSaver(inner, { key: "key-a" }, codec);

  it("AC1: 10,080 candles reach the store sealed and about 10 times smaller, and come back whole", async () => {
    const plainInner = new MemorySaver();
    const compressedInner = new MemorySaver();
    const values = { bars: candles(), volume: 123_456 };
    const put = (saver: BaseCheckpointSaver) =>
      saver.put(config(), checkpoint("c-1", values), META as never, { bars: 1, volume: 1 });
    await put(sealed(plainInner));
    const saver = sealed(compressedInner, new PayloadCodec(Compression.zstd()));
    await put(saver);

    const tuple = await saver.getTuple(config());

    expect(tuple?.checkpoint.channel_values).toEqual(values);
    const sizeOf = async (inner: BaseCheckpointSaver) =>
      JSON.stringify((await inner.getTuple(config()))?.checkpoint.channel_values).length;
    // base64 of the ciphertext in both: the compressed one holds a fifth or less
    expect((await sizeOf(compressedInner)) * 5).toBeLessThan(await sizeOf(plainInner));
  });

  it("AC1: a row sealed before compression was configured still opens", async () => {
    const inner = new MemorySaver();
    await sealed(inner).put(config(), checkpoint("c-1", { bars: candles() }), META as never, {
      bars: 1,
    });

    const tuple = await sealed(inner, new PayloadCodec(Compression.gzip())).getTuple(config());

    expect(tuple?.checkpoint.channel_values.bars).toEqual(candles());
  });

  it("AC1: rows written with one codec read under another, and once compression is off", async () => {
    const inner = new MemorySaver();
    await sealed(inner, new PayloadCodec(Compression.brotli())).put(
      config(),
      checkpoint("c-1", { bars: candles() }),
      META as never,
      { bars: 1 },
    );

    const turnedOff = await sealed(inner).getTuple(config());

    expect(turnedOff?.checkpoint.channel_values.bars).toEqual(candles());
  });

  it("AC1: pending writes and the metadata's writes are compressed and open too", async () => {
    const inner = new MemorySaver();
    const saver = sealed(inner, new PayloadCodec(Compression.zstd()));
    const stored = await saver.put(
      config(),
      checkpoint("c-1", { n: 1 }),
      { ...META, writes: { node: { bars: candles() } } } as never,
      { n: 1 },
    );
    await saver.putWrites(stored, [["bars", candles()]], "task-1");

    const tuple = await saver.getTuple(config());

    expect((tuple?.metadata as { writes?: unknown }).writes).toEqual({ node: { bars: candles() } });
    expect(tuple?.pendingWrites?.[0]?.[2]).toEqual(candles());
  });
});

describe("#1661 AC1: the compressing checkpointer (no piiSecret)", () => {
  const compressing = (inner: BaseCheckpointSaver, codec: PayloadCodec) =>
    new CompressingCheckpointSaver(inner, codec);

  it("AC1: 10,080 candles are stored as one envelope and read whole", async () => {
    const inner = new MemorySaver();
    const saver = compressing(inner, new PayloadCodec(Compression.zstd()));
    const values = { bars: candles(), small: "x" };
    await saver.put(config(), checkpoint("c-1", values), META as never, { bars: 1, small: 1 });

    const tuple = await saver.getTuple(config());
    const raw = (await inner.getTuple(config()))?.checkpoint.channel_values;

    expect(tuple?.checkpoint.channel_values).toEqual(values);
    expect(raw?.small).toBe("x"); // below minBytes: as a store without compression keeps it
    expect(raw?.bars).toMatchObject({ "$agboss-compressed": 1 });
    expect(JSON.stringify(raw).length).toBeLessThan(JSON.stringify(values).length / 4);
  });

  it("AC1: what it stores is plain JSON: it survives a store that keeps JSON text and reads back as text", async () => {
    const inner = new MemorySaver();
    const saver = compressing(inner, new PayloadCodec(Compression.gzip()));
    await saver.put(config(), checkpoint("c-1", { bars: candles() }), META as never, { bars: 1 });
    const raw = (await inner.getTuple(config()))?.checkpoint.channel_values.bars;

    const throughJson: unknown = JSON.parse(JSON.stringify(raw));

    expect(throughJson).toEqual(raw);
    expect(typeof (raw as { d: unknown }).d).toBe("string");
    const viaJson = new MemorySaver();
    await viaJson.put(config(), checkpoint("c-1", { bars: throughJson }), META as never, {
      bars: 1,
    });
    const tuple = await compressing(viaJson, new PayloadCodec()).getTuple(config());
    expect(tuple?.checkpoint.channel_values.bars).toEqual(candles());
  });

  it("AC1: omitting compression writes plain values: the store holds what it held before", async () => {
    const inner = new MemorySaver();
    const reference = new MemorySaver();
    const saver = compressing(inner, new PayloadCodec());
    const values = { bars: candles() };

    await saver.put(config(), checkpoint("c-1", values), META as never, { bars: 1 });
    await reference.put(config(), checkpoint("c-1", values), META as never, { bars: 1 });

    expect((await inner.getTuple(config()))?.checkpoint.channel_values).toEqual(
      (await reference.getTuple(config()))?.checkpoint.channel_values,
    );
  });

  it("AC1: a row written before compression existed reads unchanged, and a value that is null stays null", async () => {
    const inner = new MemorySaver();
    await inner.put(config(), checkpoint("c-1", { bars: candles(), none: null }), META as never, {
      bars: 1,
      none: 1,
    });

    const tuple = await compressing(inner, new PayloadCodec(Compression.zstd())).getTuple(config());

    expect(tuple?.checkpoint.channel_values.bars).toEqual(candles());
    expect(tuple?.checkpoint.channel_values.none).toBeNull();
  });
});
