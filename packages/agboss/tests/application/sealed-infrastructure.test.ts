/**
 * #1401: the checkpointer is sealed only when the application names its `piiSecret` and the key is not an
 * instance's own; the rotation's previous key goes with it.
 */
import { MemorySaver } from "../../src/langchain-adapter/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { describe, expect, it } from "vitest";
import { CompressingCheckpointSaver } from "../../src/app/compressing-checkpointer.js";
import { Compression } from "../../src/storage/zlib-codecs.js";
import { bytes } from "../../src/units/index.js";
import { emptyCheckpoint, type RunnableConfig } from "../../src/langchain-adapter/index.js";
import { SealingCheckpointSaver } from "../../src/app/sealed-checkpointer.js";
import { sealedInfrastructureOf } from "../../src/application/sealed-infrastructure.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";

const infrastructure = asFixture<Infrastructure>({
  checkpointer: new MemorySaver(),
  other: "kept",
});
const assembledWith = (piiSecret: string | undefined, hasDatabase = true) =>
  ({
    storage: hasDatabase ? { database: { meta: { piiSecret } } } : { database: undefined },
  }) as never;

describe("#1401: sealedInfrastructureOf", () => {
  it("an instance's own key seals nothing, even with a piiSecret named", () => {
    const out = sealedInfrastructureOf(
      infrastructure,
      { key: "k", isInstanceKey: true },
      assembledWith("secret"),
    );

    expect(out).toBe(infrastructure);
  });

  it("no piiSecret named seals nothing, with or without a database or storage", () => {
    const key = { key: "k", isInstanceKey: false };

    expect(sealedInfrastructureOf(infrastructure, key, assembledWith(undefined))).toBe(
      infrastructure,
    );
    expect(sealedInfrastructureOf(infrastructure, key, assembledWith(undefined, false))).toBe(
      infrastructure,
    );
    expect(sealedInfrastructureOf(infrastructure, key, { storage: undefined } as never)).toBe(
      infrastructure,
    );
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
