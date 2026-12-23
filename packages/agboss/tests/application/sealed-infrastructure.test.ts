/**
 * #1401: the checkpointer is sealed only when the application names its `piiSecret` and the key is not an
 * instance's own; the rotation's previous key goes with it.
 */
import { MemorySaver } from "../../src/langchain-adapter/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { describe, expect, it } from "vitest";
import {
  CompressingCheckpointSaver,
  unwrappedSaverOf,
} from "../../src/app/compressing-checkpointer.js";
import { bytes } from "../../src/units/index.js";
import { emptyCheckpoint, type RunnableConfig } from "../../src/langchain-adapter/index.js";
import { SealingCheckpointSaver } from "../../src/app/sealed-checkpointer.js";
import { sealedInfrastructureOf } from "../../src/application/sealed-infrastructure.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";
import { PayloadCodec } from "../../src/storage/payload-codec.js";
import { Compression } from "../../src/storage/zlib-codecs.js";

const infrastructure = asFixture<Infrastructure>({
  checkpointer: new MemorySaver(),
  other: "kept",
});
const assembledWith = (
  piiSecret: string | undefined,
  hasDatabase = true,
  codecs: { compression?: unknown; additionalDecoders?: unknown } = {},
) =>
  ({
    storage: hasDatabase
      ? { database: { meta: { piiSecret, ...codecs } } }
      : { database: undefined },
  }) as never;

describe("#1401: sealedInfrastructureOf", () => {
  it("an instance's own key seals nothing, even with a piiSecret named", () => {
    const out = sealedInfrastructureOf(
      infrastructure,
      { key: "k", isInstanceKey: true },
      assembledWith("secret"),
    );

    // nothing is sealed: the checkpointer only reads what an earlier configuration compressed, over the very one
    expect(out.checkpointer).toBeInstanceOf(CompressingCheckpointSaver);
    expect(out.checkpointer).not.toBeInstanceOf(SealingCheckpointSaver);
    expect(unwrappedSaverOf(out.checkpointer)).toBe(infrastructure.checkpointer);
    expect(out.steerSeal).toBeUndefined();
    expect(asFixture<{ other: string }>(out).other).toBe("kept");
  });

  it("no piiSecret named seals nothing, with or without a database or storage", () => {
    const key = { key: "k", isInstanceKey: false };

    for (const assembled of [
      assembledWith(undefined),
      assembledWith(undefined, false),
      { storage: undefined } as never,
    ]) {
      const out = sealedInfrastructureOf(infrastructure, key, assembled);

      expect(out.checkpointer).toBeInstanceOf(CompressingCheckpointSaver);
      expect(unwrappedSaverOf(out.checkpointer)).toBe(infrastructure.checkpointer);
      expect(out.steerSeal).toBeUndefined();
    }
  });

  it("#1689: the infrastructure always carries the payload codec, so compression turned off strands no queued row", () => {
    const key = { key: "k", isInstanceKey: false };

    for (const assembled of [
      assembledWith(undefined),
      assembledWith(undefined, false),
      { storage: undefined } as never,
      assembledWith("secret"),
    ]) {
      const { payloadCodec } = sealedInfrastructureOf(infrastructure, key, assembled);

      expect(payloadCodec).toBeInstanceOf(PayloadCodec);
    }
    expect(infrastructure.payloadCodec).toBeUndefined();
  });

  it("#1689: compression with no piiSecret wraps the checkpointer by a compressing one, with the codec the queue uses", async () => {
    const key = { key: "k", isInstanceKey: false };
    const gzip = Compression.gzip();

    const out = sealedInfrastructureOf(
      infrastructure,
      key,
      assembledWith(undefined, true, { compression: gzip }),
    );
    const decoders = sealedInfrastructureOf(
      infrastructure,
      key,
      assembledWith(undefined, true, { additionalDecoders: [gzip] }),
    );

    expect(out.checkpointer).toBeInstanceOf(CompressingCheckpointSaver);
    expect(decoders.checkpointer).toBeInstanceOf(CompressingCheckpointSaver);
    // the codec writes with gzip: a payload it encodes is the gzip envelope
    const plain = Buffer.from("0123456789".repeat(1_000));
    const written = await out.payloadCodec?.encode(plain);
    expect(
      Buffer.from(written ?? "")
        .toString()
        .startsWith("agboss:cmp:v1:gzip:"),
    ).toBe(true);
    // and the one with decoders only writes nothing compressed
    expect(await decoders.payloadCodec?.encode(plain)).toBe(plain);
  });

  it("#1689: a named piiSecret gives the sealing infrastructure the codec too, and it writes with the declared compressor", async () => {
    const key = { key: "k", isInstanceKey: false };

    const out = sealedInfrastructureOf(
      infrastructure,
      key,
      assembledWith("secret", true, { compression: Compression.deflate() }),
    );

    const plain = Buffer.from("0123456789".repeat(1_000));
    const written = await out.payloadCodec?.encode(plain);
    expect(
      Buffer.from(written ?? "")
        .toString()
        .startsWith("agboss:cmp:v1:deflate:"),
    ).toBe(true);
  });

  it("a named piiSecret under the application's key wraps the checkpointer and keeps the rest of the infrastructure", () => {
    const out = sealedInfrastructureOf(
      infrastructure,
      { key: "k", isInstanceKey: false, previousKey: "old" },
      assembledWith("secret"),
    );

    expect(out).not.toBe(infrastructure);
    expect(out.checkpointer).toBeInstanceOf(SealingCheckpointSaver);
    // #1529: an operator's directive is sealed under the same key and its rotation
    expect(out.steerSeal).toStrictEqual({ key: "k", previousKey: "old" });
    expect(infrastructure.steerSeal).toBeUndefined();
    expect(asFixture<{ other: string }>(out).other).toBe("kept");
    expect(infrastructure.checkpointer).toBeInstanceOf(MemorySaver);
  });

  describe("#1716: compression without a seal still wraps the checkpointer", () => {
    const gzip = Compression.gzip({ minBytes: bytes(1) });
    const assembledMeta = (meta: Record<string, unknown>) =>
      ({ storage: { database: { meta } } }) as never;
    const fresh = () =>
      asFixture<Infrastructure>({ checkpointer: new MemorySaver(), other: "kept" });
    const thread: RunnableConfig = { configurable: { thread_id: "t", checkpoint_ns: "" } };
    const value = { text: "0123456789 abcdefghij ".repeat(200) };
    const checkpoint = {
      ...emptyCheckpoint(),
      id: "c-1",
      channel_values: { blob: value },
      channel_versions: { blob: 1 },
    };
    const meta = { source: "loop", step: 1, parents: {} } as const;

    /** A row as a store keeps it after `writer` wrote it, read back through `reader`. */
    async function roundTrip(writer: Infrastructure, reader: Infrastructure) {
      await writer.checkpointer.put(thread, checkpoint, meta, { blob: 1 });
      return (await reader.checkpointer.getTuple(thread))?.checkpoint.channel_values.blob;
    }

    const noSeal = [
      ["no piiSecret", { key: "k", isInstanceKey: false }, undefined],
      ["an instance's own key", { key: "k", isInstanceKey: true }, "secret"],
    ] as const;

    it.each(noSeal)(
      "only compression set, %s: compressed by a wrapper of its own, the rest of the infrastructure kept",
      async (_, key, piiSecret) => {
        const base = fresh();
        const out = sealedInfrastructureOf(
          base,
          key,
          assembledMeta({ piiSecret, compression: gzip }),
        );

        expect(out).not.toBe(base);
        expect(out.checkpointer).toBeInstanceOf(CompressingCheckpointSaver);
        expect(out.checkpointer).not.toBeInstanceOf(SealingCheckpointSaver);
        expect(asFixture<{ other: string }>(out).other).toBe("kept");
        expect(out.steerSeal).toBeUndefined();
        await expect(roundTrip(out, out)).resolves.toStrictEqual(value);
        const stored = (await base.checkpointer.getTuple(thread))?.checkpoint.channel_values.blob;
        expect(stored).toMatchObject({ "$agboss-compressed": 1 });
      },
    );

    it.each(noSeal)(
      "only additionalDecoders set, %s: a row an old codec wrote is still read, through the wrapper",
      async (_, key, piiSecret) => {
        const base = fresh();
        const writer = sealedInfrastructureOf(
          base,
          key,
          assembledMeta({ piiSecret, compression: gzip }),
        );
        const out = sealedInfrastructureOf(
          base,
          key,
          assembledMeta({ piiSecret, additionalDecoders: [Compression.gzip()] }),
        );

        expect(out).not.toBe(base);
        expect(out.checkpointer).toBeInstanceOf(CompressingCheckpointSaver);
        expect(asFixture<{ other: string }>(out).other).toBe("kept");
        await expect(roundTrip(writer, out)).resolves.toStrictEqual(value);
        // it reads only: what it writes is not compressed
        await out.checkpointer.put(thread, { ...checkpoint, id: "c-2" }, meta, { blob: 1 });
        const kept = (await base.checkpointer.getTuple(thread))?.checkpoint.channel_values.blob;
        expect(kept).toStrictEqual(value);
      },
    );
  });
});
