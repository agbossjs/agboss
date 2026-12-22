/**
 * #1401: what a checkpoint holds reaches its store sealed (AES-256-GCM under a key derived from `piiSecret`),
 * opens on the way back, re-seals under a new key on the next write, and a value no key opens — or that was
 * never sealed — is a `CheckpointUnsealError`, the stored checkpoint untouched, no value in its message.
 */
import {
  type RunnableConfig,
  emptyCheckpoint,
  MemorySaver,
  type BaseCheckpointSaver,
} from "../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { createDecipheriv } from "node:crypto";
import { PiiKeyPurpose, purposeKeyOf } from "../../src/pii/key-hierarchy.js";
import { Compression } from "../../src/storage/zlib-codecs.js";
import { PayloadCodec } from "../../src/storage/payload-codec.js";
import { bytes } from "../../src/units/index.js";
import { OrderedCheckpointSaver } from "../../src/app/leased-checkpointer.js";
import { LedgerState } from "../../src/finops/ledger-mark.js";
import { serviceUsageOf } from "../../src/components/spend-recorder.js";
import { usd } from "../../src/units/index.js";
import {
  CheckpointUnsealError,
  SealingCheckpointSaver,
  UnsealReason,
} from "../../src/app/sealed-checkpointer.js";

const SECRET = "alice@example.com";
const config = (thread = "thread-1", ns = ""): RunnableConfig => ({
  configurable: { thread_id: thread, checkpoint_ns: ns },
});

const checkpoint = (id: string, values: Record<string, unknown>) => ({
  ...emptyCheckpoint(),
  id,
  channel_values: values,
  channel_versions: Object.fromEntries(Object.keys(values).map((channel) => [channel, 1])),
});

const META = { source: "loop", step: 1, parents: {} } as const;

const sealing = (inner: BaseCheckpointSaver, key: string, previousKey?: string) =>
  new SealingCheckpointSaver(inner, { key, previousKey });

async function failureOf(call: Promise<unknown>): Promise<unknown> {
  try {
    await call;
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("#1401: sealed checkpoints", () => {
  it("round-trips channel values, pending writes and the metadata's writes; the store holds no plain value", async () => {
    const inner: BaseCheckpointSaver = new MemorySaver();
    const saver = sealing(inner, "key-a");
    const stored = await saver.put(
      config(),
      checkpoint("c-1", { messages: [{ text: SECRET }], count: 3, empty: null }),
      { ...META, writes: { node: { email: SECRET } } } as never,
      { messages: 1, count: 1 },
    );
    await saver.putWrites(stored, [["messages", { text: SECRET }]], "task-1");

    const tuple = await saver.getTuple(config());

    expect(tuple?.checkpoint.channel_values).toEqual({
      messages: [{ text: SECRET }],
      count: 3,
      empty: null,
    });
    expect((tuple?.metadata as { writes?: unknown }).writes).toEqual({ node: { email: SECRET } });
    expect(tuple?.pendingWrites?.map(([, channel, value]) => [channel, value])).toEqual([
      ["messages", { text: SECRET }],
    ]);
    const raw = await inner.getTuple(config());
    expect(JSON.stringify([raw?.checkpoint, raw?.metadata, raw?.pendingWrites])).not.toContain(
      "example.com",
    );
    expect(raw?.checkpoint.channel_values.empty).toBeNull();
    const listed = [];
    for await (const each of saver.list(config())) listed.push(each);
    expect(listed.map((each) => each.checkpoint.channel_values.count)).toEqual([3]);
  });

  it("a rotation: the previous key opens what it sealed, a lost key does not, and the next write is under the new key", async () => {
    const inner: BaseCheckpointSaver = new MemorySaver();
    await sealing(inner, "key-old").put(config(), checkpoint("c-1", { v: SECRET }), META, { v: 1 });

    const rotated = sealing(inner, "key-new", "key-old");
    expect((await rotated.getTuple(config()))?.checkpoint.channel_values.v).toBe(SECRET);
    const lost = await failureOf(sealing(inner, "key-new").getTuple(config()));
    expect(lost).toBeInstanceOf(CheckpointUnsealError);
    expect(lost).toMatchObject({ code: "checkpoint.unseal-failed", reason: UnsealReason.KeyLost });
    expect((lost as Error).message).not.toContain(SECRET);

    await rotated.put(config(), checkpoint("c-2", { v: SECRET }), META, { v: 2 });
    expect((await sealing(inner, "key-new").getTuple(config()))?.checkpoint.channel_values.v).toBe(
      SECRET,
    );
  });

  it("a value that was never sealed, a malformed envelope and a value sealed somewhere else all fail closed", async () => {
    const inner: BaseCheckpointSaver = new MemorySaver();
    const saver = sealing(inner, "key-a");
    await inner.put(config("plain"), checkpoint("c-1", { v: SECRET }), META, { v: 1 });
    await inner.put(
      config("short"),
      checkpoint("c-1", { v: { "$agboss-sealed": 1, k: 0, d: "AA==" } }),
      META,
      { v: 1 },
    );
    await saver.put(config("one"), checkpoint("c-1", { v: SECRET }), META, { v: 1 });
    const sealedHere = (await inner.getTuple(config("one")))?.checkpoint.channel_values.v;
    await inner.put(config("two"), checkpoint("c-1", { v: sealedHere }), META, { v: 1 });
    const moved = await inner.put(
      config("one", "child"),
      checkpoint("c-1", { v: sealedHere }),
      META,
      { v: 1 },
    );

    const reasons = [
      await failureOf(saver.getTuple(config("plain"))),
      await failureOf(saver.getTuple(config("short"))),
      await failureOf(saver.getTuple(config("two"))),
      await failureOf(saver.getTuple(moved)),
    ].map((error) => (error as CheckpointUnsealError).reason);

    expect(reasons).toEqual([
      UnsealReason.Plain,
      UnsealReason.Malformed,
      UnsealReason.KeyLost,
      UnsealReason.KeyLost,
    ]);
  });

  it("an unsealed read leaves the stored checkpoint as it was, and delete and versions pass through", async () => {
    const inner: BaseCheckpointSaver = new MemorySaver();
    await sealing(inner, "key-a").put(config(), checkpoint("c-1", { v: SECRET }), META, { v: 1 });
    const before = JSON.stringify(await inner.getTuple(config()));

    await failureOf(sealing(inner, "key-b").getTuple(config()));

    expect(JSON.stringify(await inner.getTuple(config()))).toBe(before);
    const saver = sealing(inner, "key-a");
    expect(saver.getNextVersion(1)).toBe(inner.getNextVersion(1));
    await saver.deleteThread("thread-1");
    expect(await saver.getTuple(config())).toBeUndefined();
  });

  it("the usage a state keeps is read as this version keeps it after a sealed round trip: the ledger mark's date is a Date, as without sealing", async () => {
    const madeAt = new Date("2026-11-04T12:00:00.000Z");
    const paid = serviceUsageOf({ service: "serp-api", cost: usd(1) });
    const stored = {
      ...paid,
      ledger: { state: LedgerState.Written, ledgerId: "p:1", madeAt: madeAt.toISOString() },
    };
    const ordered = new OrderedCheckpointSaver(new MemorySaver());
    const saver = sealing(ordered, "key-a");
    const put = await saver.put(config(), checkpoint("c-1", { usage: [stored] }), META, {
      usage: 1,
    });
    await saver.putWrites(put, [["usage", [stored]]], "task-1");

    const tuple = await saver.getTuple(config());

    const expected = { ...paid, ledger: { state: LedgerState.Written, ledgerId: "p:1", madeAt } };
    expect(tuple?.checkpoint.channel_values.usage).toEqual([expected]);
    expect(tuple?.pendingWrites?.[0]?.[2]).toEqual([expected]);
  });
});

/**
 * #1716: a checkpoint is compressed, then sealed, in the codec's binary envelope: the AEAD seal holds bytes, so the
 * compressed bytes go in as they are, not as base64's third more. A takeover resumes from exactly these bytes.
 */
describe("#1716: a sealed and compressed checkpoint value", () => {
  /** Every byte value, many times over: compressible, and not UTF-8 text. */
  const binary = Uint8Array.from({ length: 8192 }, (_, index) => index % 256);

  /** What the seal holds for `channel` of the first checkpoint: opened by hand under the seal's own key. */
  async function openedByHand(inner: BaseCheckpointSaver, key: string): Promise<Buffer> {
    const raw = await inner.getTuple(config());
    const stored = raw?.checkpoint.channel_values.blob as { d: string; k: number };
    const sealed = Buffer.from(stored.d, "base64");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      purposeKeyOf(key, PiiKeyPurpose.CheckpointSeal),
      sealed.subarray(0, 12),
    );
    decipher.setAAD(Buffer.from("thread-1\u0000\u0000blob"));
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    return Buffer.concat([
      decipher.update(sealed.subarray(12, sealed.length - 16)),
      decipher.final(),
    ]);
  }

  it("round-trips a binary value byte-exact, and what is sealed is the binary envelope, not the text one", async () => {
    const compression = Compression.gzip({ minBytes: bytes(1) });
    const inner: BaseCheckpointSaver = new MemorySaver();
    const saver = new SealingCheckpointSaver(
      inner,
      { key: "key-a" },
      new PayloadCodec(compression),
    );
    await saver.put(config(), checkpoint("c-1", { blob: binary }), META, { blob: 1 });

    const read = (await saver.getTuple(config()))?.checkpoint.channel_values.blob;

    expect(Buffer.from(read as Uint8Array).equals(Buffer.from(binary))).toBe(true);
    const plain = await openedByHand(inner, "key-a");
    const [type, serialised] = await inner.serde.dumpsTyped(binary);
    const typed = Buffer.concat([Buffer.from(`${type}\n`), Buffer.from(serialised)]);
    const expected = await new PayloadCodec(compression).encode(typed, { isBinary: true });
    // the compressed bytes themselves, not their base64: the same bytes, to the last one, and smaller than the text envelope
    expect(plain.toString("latin1").startsWith("agboss:cmp:v1b:gzip:")).toBe(true);
    expect(plain.equals(Buffer.from(expected))).toBe(true);
    const asText = await new PayloadCodec(compression).encode(typed);
    expect(plain.byteLength).toBeLessThan(asText.byteLength);
  });
});
