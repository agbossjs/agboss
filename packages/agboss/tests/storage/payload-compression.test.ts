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
import {
  CompressingCheckpointSaver,
  unwrappedSaverOf,
} from "../../src/app/compressing-checkpointer.js";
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

  it("AC1: a payload that is only the envelope's prefix is no envelope: it reads as it is", async () => {
    const codec = new PayloadCodec();
    const prefix = text("agboss:cmp:v1:");
    const binaryPrefix = text("agboss:cmp:v1b:");

    expect(await codec.decode(prefix)).toBe(prefix);
    expect(await codec.decode(binaryPrefix)).toBe(binaryPrefix);
  });

  it("AC1: a codec without an id, or with one that is no text, is refused", () => {
    for (const codecId of [undefined, 7, null])
      expect(() => new PayloadCodec({ ...reversing("x"), codecId } as never)).toThrow(/codecId/);
    expect(() => new PayloadCodec(undefined, [{} as never])).toThrow(/codecId/);
  });

  it("AC1: an unknown codec's id is told cut to 32 characters", async () => {
    const forged = Buffer.from(`agboss:cmp:v1:${"a".repeat(40)}:5:AAAA`);

    await expect(new PayloadCodec().decode(forged)).rejects.toMatchObject({
      code: "store.unknown-compression-codec",
      codec: "a".repeat(32),
    });
  });

  it("AC1: an envelope without its header is an unreadable record", async () => {
    const codec = new PayloadCodec(reversing("reverse-1"));

    for (const forged of ["agboss:cmp:v1:reverse-1", "agboss:cmp:v1:reverse-1:5", "agboss:cmp:v1:"])
      await expect(codec.decode(Buffer.from(`${forged}x`))).rejects.toMatchObject({
        code: "store.unreadable-record",
        record: "compressed payload (codec unknown)",
      });
  });

  it("AC1: a corrupt payload is told with its codec, its fields and the error behind it; a wrong size has none", async () => {
    const codec = new PayloadCodec();
    const stored = Buffer.from(
      await new PayloadCodec(Compression.gzip()).encode(repeated),
    ).toString();
    const data = stored.split(":")[5] ?? "";

    const corrupt: unknown = await codec
      .decode(Buffer.from("agboss:cmp:v1:gzip:44000:AAAAAA"))
      .catch((error: unknown) => error);
    const wrongSize: unknown = await codec
      .decode(Buffer.from(`agboss:cmp:v1:gzip:7:${data}`))
      .catch((error: unknown) => error);

    expect(corrupt).toMatchObject({
      code: "store.unreadable-record",
      record: "compressed payload (codec gzip)",
      fields: "the compressed bytes or the declared size",
    });
    expect((corrupt as Error).cause).toBeInstanceOf(Error);
    expect(wrongSize).toMatchObject({ record: "compressed payload (codec gzip)" });
    expect((wrongSize as Error).cause).toBeUndefined();
  });

  it("AC1: a payload that expands to exactly the limit, and says so, is read", async () => {
    const codec = new PayloadCodec(reversing("reverse-1", { maxDecompressedBytes: bytes(1_024) }));
    const data = Buffer.alloc(1_024, 7).toString("base64url");

    const read = await codec.decode(Buffer.from(`agboss:cmp:v1:reverse-1:1024:${data}`));

    expect(read.byteLength).toBe(1_024);
  });

  it("AC1: a payload of exactly minBytes is compressed, one byte less is not", async () => {
    const codec = new PayloadCodec(Compression.gzip({ minBytes: bytes(500) }));

    const atMin = await codec.encode(text("a".repeat(500)));
    const below = text("a".repeat(499));

    expect(Buffer.from(atMin).toString().startsWith("agboss:cmp:v1:gzip:500:")).toBe(true);
    expect(await codec.encode(below)).toBe(below);
  });

  it("AC1: a custom codec's own minBytes is the threshold; one that names none gets the default 4 KB", async () => {
    const own = new PayloadCodec(
      reversing("pack-1", { minBytes: bytes(100), compress: (plain) => gzipSync(plain) }),
    );
    const unnamed = new PayloadCodec({
      codecId: "pack-2",
      compress: (plain) => gzipSync(plain),
      decompress: (compressed) => gunzipSync(compressed),
    });
    const small = text("a".repeat(1_000));

    expect(
      Buffer.from(await own.encode(small))
        .toString()
        .startsWith("agboss:cmp:v1:pack-1:1000:"),
    ).toBe(true);
    expect(await unnamed.encode(small)).toBe(small);
    expect(
      Buffer.from(await unnamed.encode(text("a".repeat(4_096))))
        .toString()
        .startsWith("agboss:cmp:v1:pack-2:"),
    ).toBe(true);
  });

  it("AC1: an envelope exactly as long as the payload is not kept: the payload is", async () => {
    // header `x:100:` + the 14-byte prefix + 80 base64url characters of 60 bytes = 100
    const equal = new PayloadCodec({
      codecId: "x",
      minBytes: bytes(1),
      compress: () => Buffer.alloc(60, 1),
      decompress: (compressed) => compressed,
    });
    const plain = text("a".repeat(100));

    expect(await equal.encode(plain)).toBe(plain);
  });

  it.each(["", "UPPER", "has space", "none", "x".repeat(33)])(
    "AC1: the codec id %j is refused",
    (codecId) => {
      expect(() => new PayloadCodec(reversing(codecId))).toThrow(/codecId/);
    },
  );
});

describe("#1661 AC1: the built-in codecs", () => {
  it("AC1: the defaults are 4 KB to compress and 32 MB to expand, and the options replace them", () => {
    for (const [, codecOf] of BUILT_INS) {
      expect(codecOf().minBytes).toBe(kilobytes(4));
      expect(codecOf().maxDecompressedBytes).toBe(megabytes(32));
      expect(codecOf({ minBytes: bytes(7), maxDecompressedBytes: kilobytes(1) })).toMatchObject({
        minBytes: bytes(7),
        maxDecompressedBytes: kilobytes(1),
      });
    }
  });

  it.each(BUILT_INS)(
    "AC1: %s stops expanding at its own maxDecompressedBytes",
    async (_id, codecOf) => {
      const codec = codecOf({ maxDecompressedBytes: kilobytes(1) });
      const compressed = await codec.compress(Buffer.alloc(100_000));

      await expect(codec.decompress(compressed)).rejects.toMatchObject({
        code: "ERR_BUFFER_TOO_LARGE",
      });
    },
  );

  it("AC1: brotli's quality is the one given, and its minBytes is kept", async () => {
    const sample = Buffer.from(JSON.stringify(candles().slice(0, 500)));

    const low = await Compression.brotli({ quality: 0 }).compress(sample);
    const high = await Compression.brotli({ quality: 11 }).compress(sample);

    expect(high.byteLength).toBeLessThan(low.byteLength);
    expect(Compression.brotli({ minBytes: bytes(9) }).minBytes).toBe(bytes(9));
  });

  it.each(BUILT_INS.filter(([id]) => id !== "brotli"))(
    "AC1: %s's level is the one given",
    async (id, codecOf) => {
      const sample = Buffer.from(JSON.stringify(candles().slice(0, 500)));

      const low = await codecOf({ level: 1 }).compress(sample);
      const high = await codecOf({ level: id === "zstd" ? 19 : 9 }).compress(sample);

      expect(high.byteLength).toBeLessThan(low.byteLength);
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
      saver.put(config(), checkpoint("c-1", values), META, { bars: 1, volume: 1 });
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
    await sealed(inner).put(config(), checkpoint("c-1", { bars: candles() }), META, {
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
      META,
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
    await saver.put(config(), checkpoint("c-1", values), META, { bars: 1, small: 1 });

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
    await saver.put(config(), checkpoint("c-1", { bars: candles() }), META, { bars: 1 });
    const raw = (await inner.getTuple(config()))?.checkpoint.channel_values.bars;

    const throughJson: unknown = JSON.parse(JSON.stringify(raw));

    expect(throughJson).toEqual(raw);
    expect(typeof (raw as { d: unknown }).d).toBe("string");
    const viaJson: BaseCheckpointSaver = new MemorySaver();
    await viaJson.put(config(), checkpoint("c-1", { bars: throughJson }), META, {
      bars: 1,
    });
    const tuple = await compressing(viaJson, new PayloadCodec()).getTuple(config());
    expect(tuple?.checkpoint.channel_values.bars).toEqual(candles());
  });

  it("AC1: omitting compression writes plain values: the store holds what it held before", async () => {
    const inner = new MemorySaver();
    const reference: BaseCheckpointSaver = new MemorySaver();
    const saver = compressing(inner, new PayloadCodec());
    const values = { bars: candles() };

    await saver.put(config(), checkpoint("c-1", values), META, { bars: 1 });
    await reference.put(config(), checkpoint("c-1", values), META, { bars: 1 });

    expect((await inner.getTuple(config()))?.checkpoint.channel_values).toEqual(
      (await reference.getTuple(config()))?.checkpoint.channel_values,
    );
  });

  it("AC1: a user value carrying $agboss-compressed is escaped even with compression off, and unmarked values skip serialisation when off", async () => {
    const marked = { "$agboss-compressed": 1, d: "not-an-envelope" };
    const plain = { note: "hello", nested: { ok: true } };

    const compressedInner = new MemorySaver();
    const onSaver = new CompressingCheckpointSaver(
      compressedInner,
      new PayloadCodec(Compression.zstd()),
    );
    await onSaver.put(config(), checkpoint("c-1", { marked }), META, { marked: 1 });
    expect(
      (await compressedInner.getTuple(config()))?.checkpoint.channel_values.marked,
    ).not.toEqual(marked);
    expect((await onSaver.getTuple(config()))?.checkpoint.channel_values.marked).toEqual(marked);

    const offInner = new MemorySaver();
    const dumped: unknown[] = [];
    const origDumps = offInner.serde.dumpsTyped.bind(offInner.serde);
    offInner.serde.dumpsTyped = (...args: Parameters<typeof origDumps>) => {
      dumped.push(args[0]);
      return origDumps(...args);
    };
    const offSaver = new CompressingCheckpointSaver(offInner, new PayloadCodec());

    await offSaver.put(config("plain"), checkpoint("c-p", { plain, text: "hi" }), META, {
      plain: 1,
      text: 1,
    });
    expect(dumped).not.toContain(plain);
    expect(dumped).not.toContain("hi");
    expect((await offInner.getTuple(config("plain")))?.checkpoint.channel_values.plain).toEqual(
      plain,
    );

    await offSaver.put(config("marked"), checkpoint("c-m", { marked }), META, { marked: 1 });
    expect(dumped).toContain(marked);
    expect(
      (await offInner.getTuple(config("marked")))?.checkpoint.channel_values.marked,
    ).not.toEqual(marked);
    expect((await offSaver.getTuple(config("marked")))?.checkpoint.channel_values.marked).toEqual(
      marked,
    );
  });

  it("AC1: a row written before compression existed reads unchanged, and a value that is null stays null", async () => {
    const inner: BaseCheckpointSaver = new MemorySaver();
    await inner.put(config(), checkpoint("c-1", { bars: candles(), none: null }), META, {
      bars: 1,
      none: 1,
    });

    const tuple = await compressing(inner, new PayloadCodec(Compression.zstd())).getTuple(config());

    expect(tuple?.checkpoint.channel_values.bars).toEqual(candles());
    expect(tuple?.checkpoint.channel_values.none).toBeNull();
  });
});

describe("#1661 AC1: the compressing checkpointer, the whole contract", () => {
  const codecOf = () => new PayloadCodec(Compression.zstd());

  /** An inner saver that keeps what `put` was given, as it was given. */
  class Recording extends MemorySaver {
    puts: { metadata: unknown; values: Record<string, unknown> }[] = [];
    override put(...args: Parameters<MemorySaver["put"]>) {
      this.puts.push({ metadata: args[2], values: args[1].channel_values });
      return super.put(...args);
    }
  }

  /** An inner saver whose tuples carry neither metadata nor pending writes. */
  class Bare extends MemorySaver {
    override async getTuple(...args: Parameters<MemorySaver["getTuple"]>) {
      const tuple = await super.getTuple(...args);
      if (tuple === undefined) return undefined;
      return { config: tuple.config, checkpoint: tuple.checkpoint };
    }
  }

  /** A codec that counts what it is asked to compress. */
  const counting = () => {
    const seen: number[] = [];
    const codec = new PayloadCodec({
      codecId: "count-1",
      minBytes: bytes(1),
      compress: (plain) => {
        seen.push(plain.byteLength);
        return gzipSync(plain);
      },
      decompress: (compressed) => gunzipSync(compressed),
    });
    return { codec, seen };
  };

  it("AC1: a thread nothing was written to has no tuple", async () => {
    const saver = new CompressingCheckpointSaver(new MemorySaver(), codecOf());

    expect(await saver.getTuple(config("nobody"))).toBeUndefined();
  });

  it("AC1: list opens every tuple it yields, metadata included", async () => {
    const inner = new MemorySaver();
    const saver = new CompressingCheckpointSaver(inner, codecOf());
    await saver.put(config(), checkpoint("c-1", { bars: candles() }), META, { bars: 1 });

    const listed = [];
    for await (const tuple of saver.list(config())) listed.push(tuple);

    expect(listed).toHaveLength(1);
    expect(listed[0]?.checkpoint.channel_values.bars).toEqual(candles());
    expect(listed[0]?.metadata).toMatchObject(META);
  });

  it("AC1: the metadata's writes are stored as an envelope, and read whole; a metadata without writes is stored as it is", async () => {
    const inner = new Recording();
    const saver = new CompressingCheckpointSaver(inner, codecOf());
    const writes = { node: { bars: candles() } };

    const stored = await saver.put(
      config(),
      checkpoint("c-1", { n: 1 }),
      { ...META, writes } as never,
      { n: 1 },
    );
    await saver.put(stored, checkpoint("c-2", { n: 2 }), META, { n: 2 });

    expect((inner.puts[0]?.metadata as { writes?: unknown }).writes).toMatchObject({
      "$agboss-compressed": 1,
    });
    expect(inner.puts[0]?.metadata).toMatchObject(META);
    expect(inner.puts[1]?.metadata).toStrictEqual(META);
    const first = await saver.getTuple({
      configurable: { thread_id: "thread-1", checkpoint_ns: "", checkpoint_id: "c-1" },
    });
    expect((first?.metadata as { writes?: unknown }).writes).toEqual(writes);
    expect(first?.metadata).toMatchObject(META);
  });

  it("AC1: a null writes in the metadata stays null", async () => {
    const inner = new Recording();
    const saver = new CompressingCheckpointSaver(inner, codecOf());

    await saver.put(config(), checkpoint("c-1", { n: 1 }), { ...META, writes: null } as never, {
      n: 1,
    });

    expect((inner.puts[0]?.metadata as { writes?: unknown }).writes).toBeNull();
  });

  it("AC1: pending writes are stored as envelopes, and read whole with their task and channel", async () => {
    const inner = new MemorySaver();
    const saver = new CompressingCheckpointSaver(inner, codecOf());
    const stored = await saver.put(config(), checkpoint("c-1", { n: 1 }), META, { n: 1 });

    await saver.putWrites(
      stored,
      [
        ["bars", candles()],
        ["small", 1],
      ],
      "task-1",
    );

    const raw = (await inner.getTuple(config()))?.pendingWrites;
    const read = (await saver.getTuple(config()))?.pendingWrites;
    expect(raw?.[0]?.[2]).toMatchObject({ "$agboss-compressed": 1 });
    expect(raw?.[1]?.[2]).toBe(1);
    expect(read).toEqual([
      ["task-1", "bars", candles()],
      ["task-1", "small", 1],
    ]);
  });

  it("AC1: a tuple the store keeps without metadata or pending writes is read as it is", async () => {
    const inner = new Bare();
    const saver = new CompressingCheckpointSaver(inner, codecOf());
    await saver.put(config(), checkpoint("c-1", { n: 1 }), META, { n: 1 });

    const tuple = await saver.getTuple(config());

    expect(tuple).toBeDefined();
    expect(tuple?.metadata).toBeUndefined();
    expect("metadata" in (tuple ?? {})).toBe(false);
    expect("pendingWrites" in (tuple ?? {})).toBe(false);
  });

  it("AC1: a tuple whose metadata holds no writes gets none", async () => {
    const saver = new CompressingCheckpointSaver(new MemorySaver(), codecOf());
    await saver.put(config(), checkpoint("c-1", { n: 1 }), META, { n: 1 });

    const tuple = await saver.getTuple(config());

    expect("writes" in (tuple?.metadata ?? {})).toBe(false);
  });

  it("AC1: nothing is compressed for a value that is null or undefined", async () => {
    const { codec, seen } = counting();
    const saver = new CompressingCheckpointSaver(new MemorySaver(), codec);

    await saver.put(config(), checkpoint("c-1", { none: null, unset: undefined, one: 1 }), META, {
      none: 1,
      unset: 1,
      one: 1,
    });
    const stored = await saver.put(config(), checkpoint("c-2", { n: 1 }), META, { n: 1 });
    await saver.putWrites(
      stored,
      [
        ["a", null],
        ["b", undefined],
      ],
      "task-1",
    );

    // only the one number was offered: `json\n1`
    expect(seen).toEqual([6, 6]);
  });

  it("AC1: a value that does not shrink is stored as it was", async () => {
    const inner = new MemorySaver();
    const saver = new CompressingCheckpointSaver(
      inner,
      new PayloadCodec(Compression.gzip({ minBytes: bytes(1) })),
    );
    const noise = new Uint8Array(randomBytes(2_000));

    await saver.put(config(), checkpoint("c-1", { noise }), META, { noise: 1 });

    expect((await inner.getTuple(config()))?.checkpoint.channel_values.noise).toEqual(noise);
  });

  it("AC1: deleteThread and getNextVersion are the inner saver's", async () => {
    const inner = new MemorySaver();
    const saver = new CompressingCheckpointSaver(inner, codecOf());
    await saver.put(config(), checkpoint("c-1", { n: 1 }), META, { n: 1 });

    await saver.deleteThread("thread-1");

    expect(await inner.getTuple(config())).toBeUndefined();
    expect(saver.getNextVersion(undefined)).toBe(inner.getNextVersion(undefined));
    expect(saver.getNextVersion(4)).toBe(inner.getNextVersion(4));
  });

  it("AC1: unwrappedSaverOf reaches the saver under the sealing and the compressing wrappers", () => {
    const inner = new MemorySaver();
    const compressing = new CompressingCheckpointSaver(inner, codecOf());
    const sealing = new SealingCheckpointSaver(inner, { key: "key-a" });

    expect(unwrappedSaverOf(inner)).toBe(inner);
    expect(unwrappedSaverOf(compressing)).toBe(inner);
    expect(unwrappedSaverOf(sealing)).toBe(inner);
    expect(unwrappedSaverOf(new SealingCheckpointSaver(compressing, { key: "key-a" }))).toBe(inner);
    expect(unwrappedSaverOf(new CompressingCheckpointSaver(sealing, codecOf()))).toBe(inner);
  });
});

describe("#1689: what a codec says of itself", () => {
  it("knownIds: the built-ins, the rotated-out decoders and its own; unknownWait: given, else ten minutes", () => {
    const mine = reversing("mine-1");
    const old = reversing("old-1");

    const codec = new PayloadCodec(mine, [old], 5_000);

    expect(codec.knownIds).toEqual(
      expect.arrayContaining(["zstd", "gzip", "brotli", "deflate", "old-1", "mine-1"]),
    );
    expect(codec.knownIds).toHaveLength(6);
    expect(codec.unknownWait).toBe(5_000);
    expect(new PayloadCodec().unknownWait).toBe(600_000);
    expect(new PayloadCodec().knownIds).toHaveLength(4);
  });

  it("assertFits: nothing is refused when nothing is compressed; else a payload past the compressor's limit, 32 MB by default", () => {
    expect(() => {
      new PayloadCodec().assertFits(Number.MAX_SAFE_INTEGER);
    }).not.toThrow();
    const gzip = new PayloadCodec(Compression.gzip());
    expect(() => {
      gzip.assertFits(megabytes(32));
    }).not.toThrow();
    expect(() => {
      gzip.assertFits(megabytes(32) + 1);
    }).toThrow(
      new StoreError.PayloadTooLarge({ codec: "gzip", maxDecompressedBytes: megabytes(32) }),
    );
    const small = new PayloadCodec(Compression.zstd({ maxDecompressedBytes: kilobytes(8) }));
    expect(() => {
      small.assertFits(kilobytes(8));
    }).not.toThrow();
    const refused = (() => {
      try {
        small.assertFits(kilobytes(8) + 1);
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(refused).toBeInstanceOf(StoreError.PayloadTooLarge);
    expect(refused).toMatchObject({ codec: "zstd", maxDecompressedBytes: kilobytes(8) });
  });

  it("codecIdOf reads the codec of an envelope — text or binary — and none from a payload stored as it was", async () => {
    const codec = new PayloadCodec(Compression.brotli());

    expect(codec.codecIdOf(await codec.encode(repeated))).toBe("brotli");
    expect(codec.codecIdOf(await codec.encode(repeated, { isBinary: true }))).toBe("brotli");
    expect(codec.codecIdOf(text("{}"))).toBeUndefined();
    expect(codec.codecIdOf(await codec.encode(text("small")))).toBeUndefined();
  });
});
