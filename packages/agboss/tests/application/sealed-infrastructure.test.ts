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

/** An outbound call as its store holds it: what `findByKey` gives. */
const stored = { tenantId: "t", rootExecutionId: "r", name: "charge", request: "" };
const outboundCalls = asFixture<Infrastructure["outboundCalls"]>({
  saveIfAbsent: (_key: unknown, intent: { readonly request: string }) => {
    stored.request = intent.request;
    return Promise.resolve(true);
  },
  findByKey: () => Promise.resolve({ ...stored }),
});
const infrastructure = asFixture<Infrastructure>({
  checkpointer: new MemorySaver(),
  outboundCalls,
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

  it("#1763: the outbound calls' store seals under the same keys, and refuses a sealed call when nothing is sealed any more", async () => {
    const site = { tenantId: "t", rootExecutionId: "r", name: "charge" };
    const saved = async (out: Infrastructure) =>
      out.outboundCalls.saveIfAbsent(site as never, { ...site, request: "card-1" } as never);
    const read = async (out: Infrastructure) => out.outboundCalls.findByKey(site as never);
    const under = (key: string, previousKey?: string) =>
      sealedInfrastructureOf(
        infrastructure,
        { key, isInstanceKey: false, ...(previousKey === undefined ? {} : { previousKey }) },
        assembledWith("secret"),
      );
    const unsealing = sealedInfrastructureOf(
      infrastructure,
      { key: "k", isInstanceKey: false },
      assembledWith(undefined),
    );

    await saved(under("k"));
    expect(stored.request).not.toContain("card-1");
    expect((await read(under("k")))?.request).toBe("card-1");
    expect((await read(under("next", "k")))?.request).toBe("card-1");
    await expect(read(under("next"))).rejects.toThrow("could not be unsealed");
    await expect(read(unsealing)).rejects.toThrow("could not be unsealed");

    await saved(unsealing);
    expect(stored.request).toBe("card-1");
    expect((await read(unsealing))?.request).toBe("card-1");
  });
});
